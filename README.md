# Elysia Agents

[![CI](https://github.com/Amad3eu/elysia-agents/actions/workflows/ci.yml/badge.svg)](https://github.com/Amad3eu/elysia-agents/actions/workflows/ci.yml)

API de agente de IA feita com Bun, Elysia e Drizzle ORM. O agente cuida da lista de tarefas de cada usuário por tool calling, pede aprovação humana antes de apagar qualquer coisa e grava cada passo no PostgreSQL.

![As 5 travas do agente: o dono vem da chave, pausa antes de apagar, aprovação atômica, um sim vale uma vez e tudo fica no banco](docs/travas.gif)

Execução real com o Gemini (`gemini-3.5-flash-lite`) em 14/12/2026. O agente criou duas tarefas, transformou "até sexta" em 2026-12-18 e parou antes de apagar. Só apagou depois do sim, e o mesmo sim mandado de novo recebeu 409. Latências e ids são os da execução.

![Execução real com o Gemini: cria duas tarefas, para antes de apagar, apaga depois do sim e responde 409 ao segundo sim](docs/demo-real.gif)

## Como funciona

1. `POST /runs` recebe o pedido em texto. O runner chama o modelo com as ferramentas disponíveis.
2. Quando o modelo pede uma ferramenta, o runner confere os argumentos com Zod, executa e devolve o resultado ao modelo. Argumento inválido, ferramenta desconhecida e JSON malformado voltam para o modelo como erro, e ele pode corrigir o pedido.
3. O ciclo termina na resposta final ou no teto de chamadas ao modelo (8 por padrão), que segura um modelo em loop.
4. `delete_task` pausa a execução em `awaiting_approval`. `POST /runs/:id/approval` aprova ou recusa; na recusa, o modelo recebe a negativa e responde ao usuário.

Cada chamada ao modelo e cada ferramenta executada vira uma linha em `agent_steps`, com argumentos, resultado, erro, latência e tokens.

### A pausa para aprovação

```mermaid
sequenceDiagram
    actor U as Usuário
    participant API as Elysia
    participant R as Runner
    participant M as Modelo
    participant DB as PostgreSQL
    U->>API: POST /runs "apague a tarefa antiga"
    API->>R: startRun(usuário da chave)
    R->>M: conversa + ferramentas
    M-->>R: delete_task(task_id)
    R->>DB: status = awaiting_approval
    R-->>U: 200, execução pausada
    Note over U,DB: pode levar horas: a conversa está no banco
    U->>API: POST /runs/:id/approval { approved: true }
    API->>DB: UPDATE ... WHERE status = 'awaiting_approval'
    alt primeira resposta
        R->>DB: apaga a tarefa do usuário
        R->>M: resultado da ferramenta
        M-->>R: resposta final
        R-->>U: completed
    else resposta repetida
        API-->>U: 409
    end
```

## Decisões

- **O dono dos dados vem da chave, nunca do modelo.** A chave da API resolve o usuário, e toda consulta das ferramentas filtra por ele. Um id de tarefa de outra pessoa cai no mesmo "task not found" de um id que não existe.
- **A conversa fica salva no banco.** É o que permite pausar para aprovação e retomar depois, mesmo que o processo reinicie no meio. Por isso o loop é próprio, sem framework de agentes: o estado inteiro é uma linha em `agent_runs`.
- **A aprovação é atômica.** O status só muda de `awaiting_approval` para `running` num `UPDATE ... WHERE status = 'awaiting_approval'`. Duas respostas ao mesmo tempo executam a ferramenta uma vez, e a segunda recebe 409.
- **A aprovação vale para uma chamada só.** Alguns provedores repetem ids de chamada entre turnos; um `delete_task` novo com o mesmo id volta a pedir aprovação.
- **Erro de regra volta para o modelo; erro inesperado para a execução.** "Tarefa não encontrada" é resultado da ferramenta. Banco fora do ar marca a execução como `failed` e sobe o erro.
- **O schema da ferramenta é um só.** O JSON Schema que o modelo lê sai do mesmo schema Zod que valida a resposta dele.
- **A execução roda dentro da requisição.** Basta para este volume; com execuções longas, o caminho é uma fila e uma resposta 202 com o id.

## Stack

- **Bun:** runtime, cliente SQL nativo (`Bun.SQL`) e `bun test`
- **Elysia:** rotas com validação, autenticação por `resolve` e documentação OpenAPI em `/openapi`
- **Drizzle ORM e drizzle-kit:** schema em TypeScript e migrations SQL versionadas
- **PostgreSQL**, com `jsonb` para a conversa e a trilha de auditoria
- **Zod** nos schemas das ferramentas, **Eden** como cliente tipado nos testes e **PGlite** como Postgres em memória nos testes

O provedor de LLM é qualquer endpoint compatível com chat completions da OpenAI (OpenAI, OpenRouter, Ollama), chamado com `fetch`, sem SDK.

## Rotas

| Método | Rota | O que faz |
| --- | --- | --- |
| GET | `/health` | Verificação de saúde, sem chave |
| GET | `/tasks` | Tarefas do usuário da chave |
| POST | `/runs` | Executa o agente com `{ "input": "..." }` |
| GET | `/runs/:id` | Execução com passos, uso de tokens e aprovação pendente |
| POST | `/runs/:id/approval` | `{ "approved": true }` ou `false` |

Todas, menos `/health`, pedem `Authorization: Bearer <chave>`.

## Rodar localmente

```bash
bun install
docker compose up -d
cp .env.example .env      # ajuste LLM_BASE_URL, LLM_MODEL e LLM_API_KEY
bun run db:migrate
bun run db:seed           # mostra a chave da API uma vez só
bun run dev
```

```bash
curl -s localhost:3000/runs \
  -H "authorization: Bearer $CHAVE" \
  -H 'content-type: application/json' \
  -d '{"input":"Crie uma tarefa para pagar o boleto até sexta"}'
```

## Testes

```bash
bun test
bun run typecheck
```

Os testes rodam num Postgres em memória (PGlite) com as mesmas migrations da produção, então erro de SQL, de enum e de constraint aparece no teste. O modelo é um provedor de roteiro: sem rede, sem chave e com resultado repetível. A CI roda os testes, o typecheck e confere se a migration gerada bate com o schema.

## Licença

MIT
