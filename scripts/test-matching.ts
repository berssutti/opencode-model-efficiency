import assert from 'node:assert/strict'
import mappings from '../mappings.json'
import { matchAaModels } from './matching'
import type { MappingsFile, RawAaModel } from './matching'
import type { OpenCodeModel } from '../src/types'

function model(id: string, name: string): OpenCodeModel {
  return {
    id,
    name,
    description: '',
    family: null,
    open_weights: true,
    context: null,
    max_output: null,
    prices: { input: 1, output: 2, cache_read: 0, cache_write: null },
    price_overrides: [],
    monthly_usage: null,
    training: false,
    limited_regions: false,
    free: true,
    has_pricing_complexity: false,
  }
}

function aa(slug: string, name: string, evaluations?: RawAaModel['evaluations']): RawAaModel {
  return { slug, name, evaluations }
}

const noMappings: MappingsFile = { models: {} }
const hy4Flash = model('hy4-flash', 'Hy4 flash')
const tencentHy4Flash = aa('tencent-hy4-flash', 'Tencent Hy4 Flash')
const [hy4FlashMatch] = matchAaModels([hy4Flash], [tencentHy4Flash], mappings)
assert.equal(hy4FlashMatch.status, 'matched')
assert.equal(hy4FlashMatch.aa, tencentHy4Flash)

const flash = model('deepseek-v4.1-flash', 'DeepSeek V4.1 Flash 1214')
const flash1214 = aa('deepseek-v4-1-flash-1214', 'DeepSeek V4.1 Flash 1214 (Max)')
const flash1017 = aa('deepseek-v4-1-flash-1017', 'DeepSeek V4.1 Flash 1017 (Max)', {
  artificial_analysis_intelligence_index: 99,
})
const flashMapping: MappingsFile = {
  models: {
    [flash.id]: {
      expectedName: flash.name,
      slugs: [flash1214.slug],
      effort: 'max',
    },
  },
}

// Exercita a configuração publicada, inclusive quando a AA usa um slug genérico.
const generic = { ...flash1214, slug: 'deepseek-v4-1-flash' }
for (const catalog of [[flash1017, generic], [generic, flash1017]]) {
  const [result] = matchAaModels([flash], catalog, mappings)
  assert.equal(result.aa, generic)
}
assert.equal(matchAaModels([flash], [flash1017], mappings)[0].status, 'version_mismatch')
assert.equal(matchAaModels([flash], [generic, flash1214], mappings)[0].status, 'ambiguous')
assert.equal(matchAaModels([flash], [{ ...flash1017, slug: flash1214.slug }], flashMapping)[0].status,
  'version_mismatch', 'mesmo um slug autorizado precisa ter a versão correta')

for (const catalog of [[flash1214], [flash1017, flash1214]]) {
  const [decision] = matchAaModels([flash], catalog, flashMapping)
  assert.equal(decision.status, 'matched', 'Flash 1214 deve encontrar sua própria versão')
  assert.equal(decision.aa?.slug, flash1214.slug)
}
const [wrongVersion] = matchAaModels([flash], [flash1017], flashMapping)
assert.notEqual(wrongVersion.status, 'matched', 'Flash 1017 não pode substituir 1214')
assert.equal(wrongVersion.aa, undefined)

// Índices não participam da identidade: ausência ou presença não muda a decisão.
const withIndex = { ...flash1214, evaluations: { artificial_analysis_intelligence_index: 42 } }
const [withoutMetrics] = matchAaModels([flash], [flash1214], flashMapping)
const [withMetrics] = matchAaModels([flash], [withIndex], flashMapping)
assert.equal(withoutMetrics.status, withMetrics.status)
assert.equal(withoutMetrics.aa?.slug, withMetrics.aa?.slug)

// Versões em parênteses são parte da identidade, não anotações descartáveis.
const versioned = model('example', 'Example (2.1)')
const [parenthesized] = matchAaModels([versioned], [aa('example-2-1', 'Example (2.1)')], noMappings)
assert.equal(parenthesized.status, 'matched')
const [differentParenthesized] = matchAaModels([versioned], [aa('example-2-2', 'Example (2.2)')], noMappings)
assert.notEqual(differentParenthesized.status, 'matched')

const glm = model('glm-5.3', 'GLM-5.3')
const glmMax = aa('glm-5-3-max', 'GLM-5.3 (Max)')
const glmHigh = aa('glm-5-3-high', 'GLM-5.3 (High)')
const glmMapping: MappingsFile = {
  models: { [glm.id]: { expectedName: glm.name, effort: 'max' } },
}
const [effort] = matchAaModels([glm], [glmHigh, glmMax], glmMapping)
assert.equal(effort.status, 'matched')
assert.equal(effort.aa?.slug, glmMax.slug)
const [wrongEffort] = matchAaModels([glm], [glmHigh], glmMapping)
assert.notEqual(wrongEffort.status, 'matched', 'High não substitui Max')

const qwen = model('qwen-flash', 'Qwen3.8 Flash')
const qwenMax = model('qwen3.8-max', 'Qwen3.8 Max')
assert.equal(matchAaModels([qwenMax], [aa('qwen3-8-max', 'Qwen3.8 (Max)')], mappings)[0].aa,
  undefined, 'Max no nome não equivale ao esforço (Max)')
const qwenNext = aa('qwen3-8-flash-next', 'Qwen3.8 Flash Next')
const [nextOnly] = matchAaModels([qwen], [qwenNext], noMappings)
assert.notEqual(nextOnly.status, 'matched', 'Next é uma variante distinta')
const [plain] = matchAaModels([qwen], [qwenNext, aa('qwen3-8-flash', 'Qwen3.8 Flash')], noMappings)
assert.equal(plain.status, 'matched')
assert.equal(plain.aa?.slug, 'qwen3-8-flash')

const duplicate = model('duplicate', 'Example Model')
const duplicates = [aa('example-a', 'Example Model'), aa('example-b', 'Example Model')]
const [ambiguous] = matchAaModels([duplicate], duplicates, noMappings)
assert.deepEqual(matchAaModels([duplicate], [...duplicates].reverse(), noMappings), [ambiguous])
assert.equal(ambiguous.status, 'ambiguous')
assert.equal(ambiguous.aa, undefined)
assert.deepEqual(new Set(ambiguous.candidates), new Set(duplicates.map((item) => item.slug)))

const unique = model('unique', 'Unique Model')
const uniqueAa = aa('unique-model', 'Unique Model')
const ordered = matchAaModels([unique, flash, duplicate], [uniqueAa, flash1214, ...duplicates], flashMapping)
assert.deepEqual(ordered.map((decision) => decision.opencode_id), [unique.id, flash.id, duplicate.id])
assert.equal(ordered[0].status, 'matched', 'nome único funciona sem regra')
assert.equal(ordered[0].aa?.slug, uniqueAa.slug)

const staleMapping: MappingsFile = {
  models: { [unique.id]: { expectedName: 'Nome anterior', slugs: [uniqueAa.slug] } },
}
const [stale] = matchAaModels([unique], [uniqueAa], staleMapping)
assert.equal(stale.status, 'stale_mapping')
assert.equal(stale.aa, undefined)

const strictMapping: MappingsFile = {
  models: { [unique.id]: { expectedName: unique.name, slugs: ['outro-slug'] } },
}
const [strict] = matchAaModels([unique], [uniqueAa], strictMapping)
assert.notEqual(strict.status, 'matched', 'slug não listado não deve ser aceito por nome')
assert.equal(strict.aa, undefined)

console.log('✓ test:matching — todos os casos passaram')
