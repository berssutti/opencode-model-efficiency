import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildRanking } from '../src/lib/ranking'
import { matchAaModels, type MappingsFile, type RawAaModel } from './matching'
import type {
  AAModel,
  AAFile,
  MetaFile,
  ModelsFile,
  OpenCodeModel,
  Plan,
  PriceOverride,
  RankingFile,
} from '../src/types'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DATA_DIR = path.join(ROOT, 'public', 'data')
const MAPPINGS_PATH = path.join(ROOT, 'mappings.json')
const OPENCODE_URL = 'https://opencode.ai/inference/go/v1/models'
const AA_URL = 'https://artificialanalysis.ai/api/v2/language/models/free'
const PLANS: Plan[] = ['go', 'go_plus']

/* ---------- Tipos das APIs ---------- */

interface RawOverride {
  when?: { context?: { gt?: number } }
  price?: number
  cache?: { read?: number }
}

interface RawPrice {
  price?: number
  cache?: { read?: number; write?: number | Record<string, number> }
  overrides?: RawOverride[]
}

interface RawOpenCodeModel {
  id: string
  name: string
  canonical_id?: string
  description?: string
  family?: string
  open_weights?: boolean
  limit?: { context?: number; output?: number }
  cost?: {
    text?: { input?: RawPrice; output?: RawPrice }
    multipliers?: unknown[]
  }
  go?: {
    monthly_usage?: { go?: number | null; 'go-plus'?: number | null } | null
    training?: boolean
    limited_regions?: boolean
  }
}

interface RawAaResponse {
  intelligence_index_version?: number | string | null
  pagination?: { page?: number; has_more?: boolean }
  data?: RawAaModel[]
}

/* ---------- Helpers ---------- */

async function fetchJson(
  url: string,
  headers: Record<string, string> = {},
  retries = 2,
): Promise<unknown> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await fetch(url, { headers })
      if (!response.ok) {
        const body = (await response.text()).slice(0, 300)
        throw new Error(`HTTP ${response.status} em ${url}: ${body}`)
      }
      return (await response.json()) as unknown
    } catch (error) {
      if (attempt >= retries) throw error
      console.warn(`  falha na tentativa ${attempt + 1}, tentando novamente…`)
      await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)))
    }
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await readFile(filePath)
    return true
  } catch {
    return false
  }
}

async function writeJson(fileName: string, value: unknown): Promise<void> {
  const target = path.join(DATA_DIR, fileName)
  const temp = `${target}.tmp`
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  // renomear no mesmo diretório é atômico: nunca deixa um JSON truncado.
  await rename(temp, target)
}

async function readPrevious<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path.join(DATA_DIR, file), 'utf8')) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/* ---------- Transformação do catálogo OpenCode ---------- */

function collectPriceOverrides(input?: RawPrice, output?: RawPrice): PriceOverride[] {
  const byThreshold = new Map<number, PriceOverride>()

  const add = (raw: RawPrice | undefined, kind: 'input' | 'output') => {
    for (const override of raw?.overrides ?? []) {
      const threshold = override.when?.context?.gt
      if (typeof threshold !== 'number') continue

      const entry = byThreshold.get(threshold) ?? {
        context_gt: threshold,
        input: null,
        output: null,
        cache_read: null,
      }

      if (kind === 'input') {
        if (typeof override.price === 'number') entry.input = override.price
        if (typeof override.cache?.read === 'number') entry.cache_read = override.cache.read
      } else if (typeof override.price === 'number') {
        entry.output = override.price
      }

      byThreshold.set(threshold, entry)
    }
  }

  add(input, 'input')
  add(output, 'output')
  return [...byThreshold.values()].sort((a, b) => a.context_gt - b.context_gt)
}

function toModel(raw: RawOpenCodeModel): OpenCodeModel {
  const input = raw.cost?.text?.input
  const output = raw.cost?.text?.output
  const cacheWriteRaw = input?.cache?.write
  const monthlyRaw = raw.go?.monthly_usage ?? null
  const cacheWritePremium =
    typeof cacheWriteRaw === 'number'
      ? cacheWriteRaw > 0
      : cacheWriteRaw
        ? Object.values(cacheWriteRaw).some((value) => typeof value === 'number' && value > 0)
        : false

  const monthly = monthlyRaw
    ? {
        go: typeof monthlyRaw.go === 'number' ? monthlyRaw.go : null,
        go_plus: typeof monthlyRaw['go-plus'] === 'number' ? monthlyRaw['go-plus'] : null,
      }
    : null

  return {
    id: raw.id,
    name: raw.name,
    description: raw.description ?? '',
    family: raw.family ?? null,
    open_weights: Boolean(raw.open_weights),
    context: raw.limit?.context ?? null,
    max_output: raw.limit?.output ?? null,
    prices: {
      input: input?.price ?? 0,
      output: output?.price ?? 0,
      cache_read: input?.cache?.read ?? 0,
      cache_write: typeof cacheWriteRaw === 'number' ? cacheWriteRaw : null,
    },
    price_overrides: collectPriceOverrides(input, output),
    monthly_usage: monthly,
    training: Boolean(raw.go?.training),
    limited_regions: Boolean(raw.go?.limited_regions),
    free: monthly === null,
    // Overrides de contexto são aplicados pela calculadora. Sobram multiplicadores
    // por horário e prêmios de cache write, que o MVP não modela.
    has_pricing_complexity: Boolean(raw.cost?.multipliers?.length || cacheWritePremium),
  }
}

/* ---------- Estruturas vazias (bootstrap sem chave da AA) ---------- */

function emptyRanking(generatedAt: string): RankingFile {
  return {
    generated_at: generatedAt,
    intelligence_index_version: null,
    plans: {
      go: { coding: [], general: [] },
      go_plus: { coding: [], general: [] },
    },
    excluded: {
      go: { coding: [], general: [] },
      go_plus: { coding: [], general: [] },
    },
  }
}

/* ---------- Main ---------- */

async function fetchModels() {
  console.log('→ Buscando catálogo do OpenCode Go…')
  const opencodeRaw = (await fetchJson(OPENCODE_URL)) as { data?: RawOpenCodeModel[] }
  const models = (opencodeRaw.data ?? []).map(toModel)

  if (models.length === 0) {
    throw new Error('O endpoint do OpenCode não retornou modelos.')
  }

  if (models.length >= 5 && !models.some((model) => model.prices.input > 0)) {
    throw new Error(
      'Schema de preços do OpenCode mudou: nenhum modelo com preço de entrada > 0. Abortando para não publicar dados zerados.',
    )
  }

  console.log(`  ${models.length} modelos no catálogo.`)
  return models
}

async function fetchAa() {
  const apiKey = process.env.AA_API_KEY
  if (!apiKey) {
    throw new Error(
      'AA_API_KEY não definida. Crie uma chave gratuita em artificialanalysis.ai e rode com a variável configurada (ou use --skip-aa para atualizar só o catálogo).',
    )
  }

  console.log('→ Buscando modelos na Artificial Analysis…')
  const aaModels: RawAaModel[] = []
  let intelligenceIndexVersion: string | null = null
  let page = 1

  for (;;) {
    const response = (await fetchJson(`${AA_URL}?page=${page}`, {
      'x-api-key': apiKey,
    })) as RawAaResponse

    aaModels.push(...(response.data ?? []))
    if (response.intelligence_index_version !== undefined && intelligenceIndexVersion === null) {
      intelligenceIndexVersion = String(response.intelligence_index_version)
    }

    if (!response.pagination?.has_more) break
    page += 1
    if (page > 20) throw new Error('Paginação da AA excedeu 20 páginas; abortando.')
  }

  if (aaModels.length === 0) {
    throw new Error('A API da Artificial Analysis não retornou modelos.')
  }
  if (!aaModels.some((aa) => aa.evaluations !== undefined)) {
    throw new Error('Schema da AA mudou: campo "evaluations" ausente em todos os modelos.')
  }
  if (!aaModels.some((aa) => aa.evaluations?.artificial_analysis_intelligence_index != null)) {
    throw new Error(
      'Schema da AA mudou: nenhum modelo com artificial_analysis_intelligence_index. Abortando para não publicar ranking vazio.',
    )
  }
  console.log(`  ${aaModels.length} modelos na AA.`)
  return { aaModels, intelligenceIndexVersion }
}

async function main(): Promise<void> {
  const skipAa = process.argv.includes('--skip-aa')
  const revalidate = process.argv.includes('--revalidate')
  const force = process.argv.includes('--force')
  const [previousModels, previousAa, previousMeta] = await Promise.all([
    readPrevious<ModelsFile>('models.json'),
    readPrevious<AAFile>('aa.json'),
    readPrevious<MetaFile>('meta.json'),
  ])
  await mkdir(DATA_DIR, { recursive: true })
  let generatedAt = new Date().toISOString()
  let models: OpenCodeModel[]
  let aaModels: RawAaModel[]
  let intelligenceIndexVersion: string | null
  if (revalidate) {
    if (skipAa || !previousModels || !previousAa?.models.length ||
        previousModels.generated_at !== previousAa.generated_at) {
      throw new Error('--revalidate requer modelos e dados da AA da mesma coleta, sem --skip-aa.')
    }
    generatedAt = previousAa.generated_at
    models = previousModels.models
    intelligenceIndexVersion = previousAa.intelligence_index_version
    // Apenas os registros salvos estão disponíveis. Não simular uma coleta completa.
    aaModels = previousAa.models
  } else {
    models = await fetchModels()
    if (skipAa) {
      await writeJson('models.json', { generated_at: generatedAt, models } satisfies ModelsFile)
      if (!previousAa) {
        await writeJson('aa.json', {
          generated_at: generatedAt,
          intelligence_index_version: null,
          models: [],
        } satisfies AAFile)
      }
      if (!(await fileExists(path.join(DATA_DIR, 'ranking.json')))) {
        await writeJson('ranking.json', emptyRanking(generatedAt))
      }
      console.log('  --skip-aa: ranking e dados da AA não foram atualizados.')
      return
    }
    const catalog = await fetchAa()
    aaModels = catalog.aaModels
    intelligenceIndexVersion = catalog.intelligenceIndexVersion
  }

  const mappings = JSON.parse(await readFile(MAPPINGS_PATH, 'utf8')) as MappingsFile
  const matches = matchAaModels(models, aaModels, mappings)

  const oldNames = new Map(previousModels?.models.map((model) => [model.id, model.name]))
  const oldAa = new Map(previousAa?.models.map((aa) => [aa.opencode_id, aa]))
  const aaById = new Map<string, AAModel>()
  for (const { aa, opencode_id } of matches) {
    if (!aa) continue
    if (revalidate) {
      const saved = oldAa.get(opencode_id)
      if (!saved || saved.slug !== aa.slug || saved.name !== aa.name) {
        throw new Error(`Novo vínculo para ${opencode_id} exige coleta completa.`)
      }
      aaById.set(opencode_id, saved)
      continue
    }
    aaById.set(opencode_id, {
      opencode_id,
      slug: aa.slug,
      name: aa.name,
      creator: aa.model_creator?.name ?? null,
      intelligence_index:
        aa.evaluations?.artificial_analysis_intelligence_index ?? null,
      engineering_index:
        aa.evaluations?.artificial_analysis_engineering_index ?? null,
      cost_per_task: aa.artificial_analysis_intelligence_index_cost?.cost_per_task?.total_cost ?? null,
      prices: {
        input: aa.pricing?.price_1m_input_tokens ?? null,
        output: aa.pricing?.price_1m_output_tokens ?? null,
        cache_read: aa.pricing?.price_1m_cache_hit_tokens ?? null,
      },
    })
  }

  const audit = matches.map(({ aa, ...decision }, i) => {
    const { id, name } = models[i]
    const saved = aaById.get(id)
    const previousName = oldNames.get(id)
    const previous = oldAa.get(id)
    const renamed = previousName && previousName !== name
    const changed = previous && (previous.slug !== aa?.slug || previous.name !== aa?.name)
    const missing = saved ? (['intelligence_index', 'engineering_index', 'cost_per_task'] as const)
      .filter((key) => saved[key] === null || (key === 'cost_per_task' && saved[key] <= 0)) : []
    const status = missing.length ? 'missing_metrics' : decision.status
    if (!saved || renamed || changed) {
      console.warn(`  ${id}: ${status}${renamed ? ` (${previousName} → ${name})` : ''}` +
        (changed ? ` [${previous.name} → ${aa?.name ?? 'sem vínculo'}]` : ''))
    }
    return {
      ...decision, opencode_name: name, status, accepted: Boolean(saved),
      aa_name: aa?.name, slug: aa?.slug,
      missing_metrics: missing.length ? missing : undefined,
      previous_name: renamed ? previousName : undefined,
      previous_aa: changed ? { slug: previous.slug, name: previous.name } : undefined,
    }
  })

  const ranking: RankingFile = {
    generated_at: generatedAt,
    intelligence_index_version: intelligenceIndexVersion,
    plans: {
      go: { coding: [], general: [] },
      go_plus: { coding: [], general: [] },
    },
    excluded: {
      go: { coding: [], general: [] },
      go_plus: { coding: [], general: [] },
    },
  }

  for (const plan of PLANS) {
    const coding = buildRanking(models, aaById, plan, 'engineering_index')
    const general = buildRanking(models, aaById, plan, 'intelligence_index')

    ranking.plans[plan].coding = coding.entries
    ranking.plans[plan].general = general.entries
    ranking.excluded[plan].coding = coding.excluded
    ranking.excluded[plan].general = general.excluded
  }

  const meta: MetaFile = {
    generated_at: generatedAt,
    aa_intelligence_index_version: intelligenceIndexVersion,
    counts: {
      opencode_models: models.length,
      matched: aaById.size,
      ranked_coding: ranking.plans.go.coding.length,
      ranked_general: ranking.plans.go.general.length,
      aa_models: revalidate ? previousMeta?.counts.aa_models : aaModels.length,
      unmatched: models.length - aaById.size,
    },
  }

  // Guarda de qualidade: se os dados encolheram de forma suspeita em relação à
  // última execução, aborta sem gravar (provável mudança de schema ou API quebrada).
  if (!force && previousMeta) {
    const previousRanked = previousMeta.counts?.ranked_general ?? 0
    const previousMatched = previousMeta.counts?.matched ?? 0
    const previousAaModels = previousMeta.counts?.aa_models ?? 0
    const problems: string[] = []

    if (previousRanked >= 5 && meta.counts.ranked_general < previousRanked / 2) {
      problems.push(
        `ranking geral caiu de ${previousRanked} para ${meta.counts.ranked_general} modelos`,
      )
    }
    if (previousMatched >= 10 && aaById.size < previousMatched / 2) {
      problems.push(`correspondências com a AA caíram de ${previousMatched} para ${aaById.size}`)
    }
    if (!revalidate && previousAaModels >= 100 && aaModels.length < previousAaModels / 2) {
      problems.push(`catálogo da AA caiu de ${previousAaModels} para ${aaModels.length} modelos`)
    }
    if (previousRanked >= 3 && meta.counts.ranked_coding === 0) {
      problems.push('ranking de programação ficou vazio (Engineering Index indisponível?)')
    }

    if (problems.length > 0) {
      throw new Error(
        `Guarda de qualidade acionada: ${problems.join('; ')}. Nada foi gravado. Se a mudança for legítima, repita com --force.`,
      )
    }
  }

  // Só grava depois de todas as coletas e cálculos terem dado certo.
  await writeJson('models.json', { generated_at: generatedAt, models } satisfies ModelsFile)
  await writeJson('aa.json', {
    generated_at: generatedAt,
    intelligence_index_version: intelligenceIndexVersion,
    models: [...aaById.values()],
  } satisfies AAFile)
  await writeJson('ranking.json', ranking)
  await writeJson('matching.json', {
    generated_at: generatedAt,
    source: revalidate ? 'saved_matches' : 'api',
    candidates_checked: aaModels.length,
    models: audit,
  })
  await writeJson('meta.json', meta)

  console.log('→ Ranking gerado:')
  console.log(
    `  plano Go: ${meta.counts.ranked_coding} em programação · ${meta.counts.ranked_general} no geral`,
  )
  console.log(
    `  plano Go Plus: ${ranking.plans.go_plus.coding.length} em programação · ${ranking.plans.go_plus.general.length} no geral`,
  )
  console.log('  Arquivos gravados em public/data/.')
}

main().catch((error: unknown) => {
  console.error('✖ Atualização abortada — nenhum dado foi sobrescrito.')
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
