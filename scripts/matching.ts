import type { OpenCodeModel } from '../src/types'

export interface RawAaModel {
  slug: string
  name: string
  model_creator?: { name?: string | null } | null
  evaluations?: Record<string, number | null>
  artificial_analysis_intelligence_index_cost?: {
    cost_per_task?: { total_cost?: number | null }
  }
  pricing?: {
    price_1m_input_tokens?: number | null
    price_1m_output_tokens?: number | null
    price_1m_cache_hit_tokens?: number | null
  }
}

export interface MappingsFile {
  models: Record<string, { expectedName: string; slugs?: string[]; effort?: string; aaName?: string }>
}

export interface MatchDecision {
  opencode_id: string
  status: 'matched' | 'unmatched' | 'version_mismatch' | 'variant_mismatch' | 'ambiguous' | 'stale_mapping'
  aa?: RawAaModel
  candidates: string[]
  via?: string
}

function normalize(value: string): string {
  return value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

// Só separamos esforços conhecidos. Revisões em parênteses fazem parte do nome.
function parseName(value: string): { name: string; effort: string | undefined } {
  const match = value.match(/\s*\((minimal|none|low|medium|high|xhigh|max)\)\s*$/i)
  return {
    name: normalize(match ? value.slice(0, match.index) : value),
    effort: match ? normalize(match[1]) : undefined,
  }
}

function mismatch(expected: string, actual: string): 'version_mismatch' | 'variant_mismatch' {
  const numbers = (name: string) => name.match(/\d+/g)?.join('.') ?? ''
  return numbers(expected) !== numbers(actual) ? 'version_mismatch' : 'variant_mismatch'
}

export function matchAaModels(
  models: OpenCodeModel[],
  aaModels: RawAaModel[],
  mappings: MappingsFile,
): MatchDecision[] {
  const catalog = aaModels.map((aa) => ({ aa, ...parseName(aa.name) }))
  const slugs = (items: typeof catalog) => items.map(({ aa }) => aa.slug).sort()
  return models.map((model): MatchDecision => {
    const rule = mappings.models[model.id]
    const base = { opencode_id: model.id }
    const current = parseName(model.name)
    const pinned = rule ? parseName(rule.expectedName) : current
    if (pinned.name !== current.name || pinned.effort !== current.effort) {
      return { ...base, status: 'stale_mapping', candidates: [] }
    }

    const expected = parseName(rule?.aaName ?? model.name)
    const effort = rule?.effort === undefined ? expected.effort : normalize(rule.effort)
    const allowed = rule?.slugs
    const pool = allowed
      ? catalog.filter(({ aa }) => allowed.includes(aa.slug))
      : catalog.filter(({ name }) => name === expected.name)
    const accepted = pool.filter((item) => item.name === expected.name && item.effort === effort)
    if (accepted.length > 1) {
      return { ...base, status: 'ambiguous', candidates: slugs(accepted) }
    }
    if (accepted.length === 1) {
      return {
        ...base, status: 'matched', aa: accepted[0].aa,
        candidates: slugs(accepted), via: allowed ? 'slug' : 'name',
      }
    }
    // Slugs relacionados servem apenas para diagnosticar a rejeição.
    const id = normalize(model.id)
    const rejected = pool.length || allowed ? pool : catalog.filter(({ aa }) => {
      const slug = normalize(aa.slug)
      return slug === id || slug.startsWith(`${id}-`)
    })
    if (!rejected.length) return { ...base, status: 'unmatched', candidates: [] }
    const versionMismatch = !rejected.some(({ name }) => name === expected.name) &&
      rejected.some(({ name }) => mismatch(expected.name, name) === 'version_mismatch')
    return {
      ...base, status: versionMismatch ? 'version_mismatch' : 'variant_mismatch',
      candidates: slugs(rejected),
    }
  })
}
