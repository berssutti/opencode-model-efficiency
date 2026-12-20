# OpenCode Model Efficiency

Aplicação web estática para comparar os modelos do **OpenCode Go** por eficiência de franquia,
combinando:

- **OpenCode Go** → preços por milhão de tokens e limite mensal de cada modelo nos planos Go e Go Plus.
- **Artificial Analysis** → Intelligence Index, Engineering Index e custo por tarefa.

Três páginas: **Ranking** (top 10 por eficiência, com visões de programação e geral), **Calculadora**
(consumo da franquia por tarefa) e **Metodologia** (fórmulas, fontes e limitações).

## Desenvolvimento 100% em Docker

Nada é instalado na máquina host — só é necessário Docker Desktop.

```bash
docker compose up dev
# http://localhost:5173
```

Outros comandos:

```bash
docker compose run --rm build                      # typecheck + build em ./dist
docker compose run --rm update                     # atualiza os JSONs (precisa da AA_API_KEY)
docker compose run --rm update sh -c "npm install && npm test"  # fórmulas, ranking e vínculos
```

O `node_modules` fica em um volume Docker, nunca no host.

## Chave da Artificial Analysis (gratuita)

1. Crie uma chave em <https://artificialanalysis.ai/api-key-management-redirect>.
2. Copie `.env.example` para `.env` e preencha `AA_API_KEY`.
3. Rode `docker compose run --rm update`.

O update tem uma **guarda de qualidade**: se a quantidade de modelos ranqueados, de
correspondências com a AA ou o catálogo da AA caírem pela metade em relação à execução anterior, o
script aborta sem gravar (proteção contra mudanças de schema e APIs quebradas). Se a mudança for
legítima, rode com `--force`:

```bash
docker compose run --rm update npm run update:data -- --force
```

Sem a chave, `--skip-aa` atualiza só o catálogo para a calculadora. O ranking anterior
permanece disponível, ou começa vazio se não houver dados:

```bash
docker compose run --rm update npm run update:data -- --skip-aa
```

## Como o ranking é calculado

Para cada modelo:

```
consumo_normalizado = custo_por_tarefa / limite_mensal_do_modelo
score_bruto         = índice / consumo_normalizado
score_exibido       = 100 × score_bruto / melhor_score_bruto
```

- Visão **Programação** (principal): Engineering Capability Index da AA (proxy de coding).
- Visão **Geral**: Intelligence Index.
- O custo por tarefa da AA é ajustado aos preços do OpenCode quando diferem (promoções).
- Modelos sem dados suficientes ou gratuitos ficam fora do ranking, com o motivo listado.
- O ranking é recalculado para Go e Go Plus, pois os limites mensais mudam entre os planos.

Detalhes completos na página de metodologia do próprio site.

## Dados e atualização automática

O arquivo `scripts/update-data.ts`:

1. Baixa `https://opencode.ai/inference/go/v1/models` (público).
2. Baixa a página da Data API da AA (`/api/v2/language/models/free`, paginada).
3. Valida a identidade dos modelos conforme as regras abaixo.
4. Recalcula os rankings e grava `public/data/{models,aa,ranking,matching,meta}.json`.

O workflow `.github/workflows/update-and-deploy.yml` roda diariamente às 06:00 UTC e a cada push
na `main`: atualiza os dados, roda os testes, builda e publica no GitHub Pages. Se a coleta falhar,
nada é sobrescrito.

### Como revisar uma correspondência

Em `public/data/matching.json`, procure o `opencode_id`. `accepted` indica se o vínculo foi
validado. `missing_metrics` lista os dados ausentes; cada tabela exige seu próprio índice e
custo por tarefa positivo. O relatório registra também mudanças de nome ou de vínculo desde
a coleta anterior e os slugs candidatos. `version_mismatch` pode indicar uma revisão que só
uma das fontes especifica.

O nome normalizado deve preservar família, versão, revisão e variante. Apenas rótulos de esforço
conhecidos entre parênteses são separados: `Max` no nome difere de `(Max)`. Sem regra, só entra
um candidato único com nome e esforço correspondentes. Nunca se desempata por nota ou ordem da API.

Em `mappings.json`, `expectedName` fixa o nome do OpenCode: se mudar, a regra fica
`stale_mapping` até revisão. `effort` especifica o esforço da AA e `aaName` permite um nome
equivalente verificado (por exemplo, o prefixo Tencent). Quando declarados, `slugs` restringem
os candidatos, sem prioridade entre eles nem busca alternativa. Mesmo um slug autorizado precisa
passar pela validação do nome e do esforço.

Para reavaliar os vínculos já salvos sem consultar as APIs, use `npm run update:data -- --revalidate`.
Isso regrava os JSONs, remove registros rejeitados e mantém a data da coleta. Exige `models.json`
e `aa.json` da mesma coleta. O relatório identifica essa análise parcial como `saved_matches`.
Só uma coleta completa pode descobrir candidatos novos ou recuperar registros descartados.

### Deploy no GitHub Pages

1. Crie o repositório e faça push da `main`.
2. Em **Settings → Secrets and variables → Actions**, adicione `AA_API_KEY` (recomendado; sem
   ela o site mantém o ranking anterior e atualiza apenas o catálogo).
3. Em **Settings → Pages**, selecione **GitHub Actions** como source.
4. Rode o workflow manualmente na primeira vez (aba **Actions → Update data and deploy → Run**).

O site usa `HashRouter` e `base: './'`, então funciona em qualquer subcaminho do Pages.

## Estrutura

```
├─ Dockerfile / docker-compose.yml     # ambiente de dev (host limpo)
├─ mappings.json                       # regras por ID do OpenCode
├─ scripts/matching.ts                 # validação de identidade dos modelos
├─ scripts/update-data.ts              # coleta + cálculo + JSONs
├─ scripts/test-calc.ts                # testes das fórmulas
├─ src/lib/calc.ts                     # fórmulas puras, compartilhadas
├─ src/pages/{Ranking,Calculator,Methodology}.tsx
└─ public/data/*.json                  # dados consumidos pelo site
```

## Limitações

- A calculadora aplica overrides por tamanho de contexto com base nos tokens de entrada informados.
  Multiplicadores horários e prêmio de cache write não entram no cálculo.
- Engineering Index é um proxy de engenharia; a AA descontinuou o Coding Index.
- Versões sem identificação suficiente ou com mais de um candidato compatível ficam fora
  até que as fontes ou uma regra revisada permitam identificar o registro correto.
- Projeto pessoal e informativo, sem afiliação com OpenCode ou Artificial Analysis.
