# Sincronizar a fatura do Nubank

Sem isto, todo lançamento é manual. Com o Pluggy (agregador via Open
Finance, regulado pelo Banco Central — não é engenharia reversa da API
privada do Nubank) e o tier gratuito de uso pessoal ("Meu Pluggy"), a fatura
do cartão sincroniza sozinha **uma vez por dia**. Não é a cada compra: tempo
real de verdade só existe no plano pago do Pluggy (a partir de R$2.500/mês),
desproporcional pra um app pessoal. Sincronização diária já tira o trabalho
de lançar na mão.

Importante: você conecta o Nubank no **próprio portal do Pluggy**
(`meu.pluggy.ai`), fora deste app — o AJÉ não pede login de banco nenhum.

## 1. Conectar o Nubank no Meu Pluggy

Em [meu.pluggy.ai](https://meu.pluggy.ai), crie uma conta gratuita (seu
"Passaporte de Dados") e conecte seu Nubank lá. É de graça por tempo
indeterminado pra uso pessoal, até 5 conexões.

## 2. Criar a aplicação e pegar as credenciais

No [Dashboard do Pluggy](https://dashboard.pluggy.ai), cadastre sua conta
(de preferência com o mesmo e-mail do Meu Pluggy) e crie uma aplicação — uma
só basta. Abra a aba **"Aplicação"**: as credenciais (`CLIENT_ID` e
`CLIENT_SECRET`) estão ali.

**Não selecione "Nubank" na lista de conectores.** Tentar conectar um banco
real diretamente pela aplicação é o fluxo comercial (pago, com aviso de
teste de 15 dias) — é exatamente isso que gera o erro "Contas de teste só
podem conectar conectores sandbox". O que você quer é diferente: existe um
conector chamado **"MeuPluggy"**, que é um proxy gratuito e lê os dados que
você já conectou no `meu.pluggy.ai` (passo 1) — é esse que não tem limite de
tempo nem precisa de aprovação. Confirmado direto na documentação oficial:
"o aviso de teste de 15 dias é da parte comercial do Dashboard e não limita
o uso pessoal" — pra uso pessoal via conector MeuPluggy, "não precisa virar
para produção, pedir aprovação nem falar com ninguém do time". Guarde o
`itemId` que aparecer ao usar esse conector.

## 3. Criar a tabela no Supabase

Em **SQL Editor** (mesmo projeto Supabase do [SUPABASE.md](SUPABASE.md)),
rode:

```sql
create table public.pluggy_tx (
  transaction_id     uuid primary key,
  user_id            uuid not null references auth.users(id) on delete cascade,
  item_id            uuid not null,
  account_id         uuid not null,
  bill_id            uuid,
  date               date not null,
  description        text not null,
  amount_cents       bigint not null,
  tipo               text not null check (tipo in ('r','d')),
  status             text not null check (status in ('PENDING','POSTED')),
  category_pluggy    text,
  installment_number int,
  installment_total  int,
  raw                jsonb not null,
  updated_at         timestamptz not null default now()
);

alter table public.pluggy_tx enable row level security;

create policy "cada um só lê a própria linha"
  on public.pluggy_tx for select
  using (auth.uid() = user_id);

-- sem policy de insert/update/delete pro client: só a service_role grava
-- aqui, a partir das funções em `api/` — o navegador só lê.

alter publication supabase_realtime add table public.pluggy_tx;
```

É uma tabela separada do `app_state` de propósito — ver "Como funciona"
abaixo.

### A tabela do extrato (conta corrente)

Só é necessária se a conta corrente estiver no consentimento — o log
`pluggy-contas` do sync diz quais contas o item traz. Sem ela, o sync da
fatura continua normal: a falha do extrato é isolada e sai no retorno como
`erroExtrato`.

```sql
create table public.pluggy_extrato (
  transaction_id  uuid primary key,
  user_id         uuid not null references auth.users(id) on delete cascade,
  item_id         uuid not null,
  account_id      uuid not null,
  date            date not null,
  description     text not null,
  amount_cents    bigint not null,
  tipo            text not null check (tipo in ('r','d')),
  status          text not null check (status in ('PENDING','POSTED')),
  category_pluggy text,
  raw             jsonb not null,
  updated_at      timestamptz not null default now()
);

create index pluggy_extrato_user_date on public.pluggy_extrato (user_id, date);

alter table public.pluggy_extrato enable row level security;

create policy "cada um só lê a própria linha"
  on public.pluggy_extrato for select
  using (auth.uid() = user_id);
```

**Separada de `pluggy_tx` de propósito.** O extrato NÃO é razão: não entra em
saldo, fatura, projeção nem contador. Com uma coluna de tipo na mesma tabela,
bastaria UMA consulta esquecer o filtro para um pix virar compra de cartão
dentro de uma fatura — e `pluggyBillEntries` varre justamente o que não tem
metadado de cartão. Com duas tabelas, esse erro não tem como acontecer.

O que ele faz é uma coisa só: o briefing fecha com "saiu da conta e não está
lançado", comparando por valor e data próxima (±3 dias, nunca por descrição —
o banco diz "Pix enviado - FULANO" onde você escreveu "Weed").

## 4. Configurar as variáveis de ambiente no Vercel

Em **Project Settings → Environment Variables**, crie:

```
PLUGGY_CLIENT_ID
PLUGGY_CLIENT_SECRET
PLUGGY_ITEM_ID
SUPABASE_URL
SUPABASE_ANON_KEY
SUPABASE_SERVICE_ROLE_KEY
AJE_USER_ID
PLUGGY_SYNC_SECRET
PLUGGY_WEBHOOK_SECRET
PLUGGY_DATE_FROM        (opcional)
```

`SUPABASE_URL` e `SUPABASE_ANON_KEY` são os mesmos que já estão em
`config.js`, só que como variável de ambiente. A `anon` é usada para validar
a sessão de quem clica em "Sincronizar agora" — é uma verificação normal de
login, por isso não serve a `service_role`, que ignoraria tudo. `SUPABASE_SERVICE_ROLE_KEY` está
em **Project Settings → API** no Supabase, ao lado da `anon key` — **essa
chave nunca pode ir pro `config.js` nem pro repositório**, ela ignora toda a
Row Level Security. `AJE_USER_ID` é o seu próprio `auth.users.id` (visível
em **Authentication → Users** no Supabase). `PLUGGY_SYNC_SECRET` é uma senha
qualquer que você inventa, só pra proteger o endpoint de resync manual.
`PLUGGY_WEBHOOK_SECRET` é outra senha qualquer, inventada por você — é o
segredo que a Pluggy vai devolver em todo webhook (passo 6), pra provar que
a chamada é dela mesma.

`PLUGGY_DATE_FROM` (formato `2026-09-18`) é opcional e corta o histórico na
origem: a Pluggy só devolve transações daquela data em diante. Sem ela, vem
tudo que existe — o que pode ser bem mais do que você quer acompanhar e
deixa cada sync caro à toa. Atenção ao escolher a data: ela precisa alcançar
o **início do ciclo** da fatura mais antiga que você quer ver inteira, não o
mês dela. Como o cartão fecha dia 17, a fatura que vence em 24/10 começa em
18/09 — cortar em 01/10 traria essa fatura incompleta. É também essa
variável que faz uma limpeza manual na tabela `pluggy_tx` valer: sem o
corte aqui, as linhas apagadas voltam no sync seguinte.

## 5. Rodar o backfill inicial

O webhook (próximo passo) só avisa de mudanças daqui pra frente — pra trazer
a fatura atual, rode uma vez:

```
curl "https://aje-woad.vercel.app/api/pluggy-sync?key=SEU_PLUGGY_SYNC_SECRET"
```

Seguro de rodar de novo quando quiser forçar um resync — é idempotente.

Depois do backfill, o mesmo sync fica a um toque na tela **Contas**, no botão
"Sincronizar agora" do cartão do Nubank. Ele não usa o `PLUGGY_SYNC_SECRET`:
`config.js` é servido publicamente, e o segredo ali deixaria qualquer um
disparar syncs. O botão se autentica com a sua sessão do Supabase, que o
endpoint confere contra o `AJE_USER_ID`. A chave em query continua valendo
para `curl` e scripts.

## 6. Cadastrar o webhook (via API, não tem formulário no painel)

Primeiro pegue uma API Key (válida por 2h):
```
curl -X POST https://api.pluggy.ai/auth \
  -H "Content-Type: application/json" \
  -d '{"clientId":"SEU_PLUGGY_CLIENT_ID","clientSecret":"SEU_PLUGGY_CLIENT_SECRET"}'
```
Com o `apiKey` da resposta, cadastre o webhook já com o segredo no header
(é esse header que `pluggy-webhook.js` confere em toda chamada):
```
curl -X POST https://api.pluggy.ai/webhooks \
  -H "X-API-KEY: SUA_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://aje-woad.vercel.app/api/pluggy-webhook",
    "event": "all",
    "headers": {"x-webhook-secret": "SEU_PLUGGY_WEBHOOK_SECRET"}
  }'
```
`"event":"all"` cadastra pra todos os eventos — a função já ignora (responde
200 sem processar) qualquer evento que não seja `item/updated`,
`transactions/created` ou `transactions/updated`, então não precisa
granularizar aqui.

## Como funciona

- As transações importadas vivem na tabela `pluggy_tx`, **separada** do
  `app_state` que já existe. `flush()` em `app.js` sobrescreve a linha
  inteira do `app_state` por `rev` — se a função de servidor escrevesse ali ao
  mesmo tempo que uma edição manual estivesse pendente, um dos dois lados
  perderia a escrita silenciosamente. Com tabela própria, os dois
  escritores nunca tocam a mesma linha.
- No navegador, essas linhas entram numa variável `pluggyTx` separada de
  `S` (não `S.pluggyTx`) — de propósito, pra nunca serem serializadas por
  `persist()`/`clone(S)` e vazarem pro `app_state` sem querer. Nada disso é
  gravado de volta.
- As compras individuais não contam separadamente no saldo — isso
  duplicaria a despesa quando a fatura também descontasse da conta
  corrente. `pluggyBillEntries()` em `core.js` soma as compras de cada ciclo
  num lançamento único por vencimento, na conta corrente, categoria Cartão
  de crédito. É esse agregado que `allTx()`/`txs()` usa pro saldo geral; as
  compras individuais só aparecem ao filtrar especificamente pela conta
  "Nubank" (mesmo seletor de conta que já existe nas telas) — é como ver o
  detalhe por trás do agregado, sem tela nova.
- O ciclo vem do mês da fatura que a própria Pluggy informa em cada
  transação (`creditCardMetadata.billForecastDate`, lido em `vencDe()`), não
  do `billId`: no tier gratuito nenhuma transação vem com `billId`
  preenchido (ver "Limitações conhecidas"). Conferido contra o extrato real,
  esse campo é o que bate com o Nubank — o dia do fechamento varia de mês a
  mês, e a parcela de compra antiga vem datada do fechamento (ex.: 2/10
  datada de 17/09 que é cobrada na fatura de outubro).
- Só quando a transação vem sem esse campo o ciclo cai no cálculo pela
  **data** (`faturaDe()`). Até o dia do fechamento
  (`FATURA_FECHA`, 17) a compra entra na fatura do próprio mês; depois dele,
  na do mês seguinte — o padrão do Nubank, que fecha 7 dias antes de vencer.
  A data é convertida pro horário de Brasília em `api/_pluggy.js` antes de
  gravar (a Pluggy manda UTC), senão compra feita à noite no dia 17 iria pra
  fatura errada.
- **As faturas futuras saem de graça disso.** A Pluggy devolve as parcelas
  já contratadas como transações com a data do mês em que serão cobradas,
  então uma compra em 10x vira automaticamente uma linha em cada uma das
  próximas 10 faturas. Não é projeção nossa: é dívida já assumida caindo no
  ciclo dela, e por isso aparece na previsão de saldo dos meses seguintes.
- **A fatura que você lançava à mão é substituída pelo agregado.** Antes da
  Pluggy, lançar "Fatura do cartão" na conta corrente era a única forma de
  registrar o cartão. Com o agregado vindo da Pluggy, o mesmo dinheiro
  passava a sair duas vezes do saldo — e ainda contava como gasto do dia no
  resumo. Onde existe fatura agregada para o ciclo, o lançamento manual sai
  de todas as somas (`ehPagamentoFatura`/`substituidas` em `core.js`). O que
  o identifica é a **descrição nomear o Nubank**, fora da conta do cartão e
  não importado.
  - **Pela descrição, e não pela categoria.** Categoria parecia o sinal
    certo (a geração de exemplo lança "Fatura do cartão" em "car"), mas nos
    dados reais ela erra nos dois sentidos: a fatura do Nubank costuma acabar
    em "Moradia", junto das outras contas do mês, e a fatura de **outro**
    cartão costuma estar em "Cartão de crédito". Pela categoria, o agregado
    do Nubank engolia a fatura de um cartão que não tem nada a ver com ele —
    apagando do saldo uma dívida real, em silêncio.
  - **Fora dos meses cobertos ele continua valendo**, porque no histórico
    anterior à Pluggy é o único registro que existe daquela despesa.
  - Ele **não some da tela**: continua na lista com o selo "Substituída pela
    fatura do Nubank", e continua clicável pra você excluir. Quem soma usa
    `monthSeries().list`; quem exibe junta `list` com `substituidas`.
- O webhook é verificado pelo header `x-webhook-secret` (segredo
  compartilhado que a própria Pluggy devolve, configurado no passo 6 — não
  é assinatura HMAC, mas já prova que a chamada veio de quem conhece o
  segredo). Mesmo assim, o corpo do webhook nunca é fonte de dado, só
  gatilho: ao receber a chamada, a função busca o estado atual direto na
  API da Pluggy com as credenciais guardadas, nunca confia em transação que
  viesse dentro do corpo do webhook.
- **O webhook tem um piso: o sync agendado.** Em nov/26 o webhook parou de
  chegar e as compras ficaram dois dias sem entrar — sem erro nenhum, só
  dado velho, que é a pior forma de falhar. Agora `/api/pluggy-sync` roda
  **duas vezes por dia** pelo cron do Vercel, às 8h e 2h UTC (~5h e ~23h de
  Brasília): a primeira antes do briefing, para ele sair com dado fresco; a
  segunda depois da leva diária da Pluggy.
  - **Por que 2h UTC:** o Nubank chega à Pluggy numa leva por volta das 00h50
    UTC (~21h50 de Brasília), com um dia e meio de atraso — a compra de 07/12
    entrou em 09/12 às 00h50 UTC. O sync das 23h UTC rodava *antes* da leva e
    só pegava o dado novo na manhã seguinte. O atraso em si é da Pluggy, não
    do sync; o briefing mostra a data da última compra justamente para isso.
  - São **duas entradas separadas** em `vercel.json`, e não um `0 */12`,
    porque no plano Hobby cada cron só pode rodar **uma vez por dia** —
    expressão mais frequente **falha o deploy**. Duas entradas no mesmo
    caminho são previstas pela Vercel (é por isso que existe o cabeçalho
    `x-vercel-cron-schedule`).
  - O cron autentica com `Authorization: Bearer <CRON_SECRET>`, a terceira
    forma aceita pelo endpoint. O resultado vai para o log porque a falha
    silenciosa aqui é `transactions: 0`: a chamada devolve 200, mas a
    conexão caiu e nada veio — indistinguível de um dia sem compras.
  - Isso **não conserta o webhook**, só deixa de depender dele. Vale
    investigar o cadastro em `https://api.pluggy.ai/webhooks` quando sobrar
    tempo; com o piso no lugar, deixou de ser urgente.
- Transações importadas são **só leitura** no app: sem botão de marcar
  realizado, sem edição. Editar criaria uma segunda versão do mesmo
  lançamento bancário, e o próximo sync reverteria a edição sem avisar.
- A conta "Nubank" é criada sozinha (`app.js`, dentro de `attachPluggy`) na
  primeira sincronização que trouxer alguma transação — com id fixo, pra não
  duplicar em recarregamentos.
- Categoria vem de um mapa pequeno (`PLUGGY_CAT_MAP` em `app.js`) das
  categorias da Pluggy pras categorias já existentes no AJÉ, com fallback
  pra "Cartão de crédito" quando não reconhece — cresce aos poucos conforme
  aparecem categorias novas nos dados reais.

## Limitações conhecidas

- **Sincronização é diária**, não por compra — ver o aviso no topo deste
  arquivo.
- **Faturas de antes do começo do controle não entram no saldo.** A Pluggy
  devolve o histórico inteiro do cartão; as faturas que venceram antes do
  primeiro lançamento manual (`inicioControle()` em `app.js`) já tinham
  saído da conta antes do saldo inicial, e somá-las de novo derrubava o
  saldo em dezenas de milhares. Elas seguem visíveis na conta Nubank.
- **O app lê `pluggy_tx` em páginas de 1000** (`fetchPluggyRows` em
  `app.js`): é o máximo que o Supabase devolve por requisição, e o
  histórico completo passa disso. Sem paginar, o excedente era cortado em
  silêncio e sumia das faturas.
- **Pagamento da fatura não entra na soma.** "Pagamento recebido"
  (categoria `Credit card payment`) aparece no extrato do Nubank, mas é o
  outro lado do lançamento "Fatura Nubank" da conta corrente. Como é pago
  no vencimento, depois do fechamento, somá-lo abateria a fatura do mês
  seguinte inteira. Ele continua visível ao filtrar pela conta Nubank.
  Só o crédito sai: "Parcelamento de Fatura" vem na mesma categoria, mas é
  débito (a parcela do acordo cobrada na fatura) e entra na soma.
- **Nenhuma transação vem com `billId`.** O produto "Credit Card Bills" da
  Pluggy (endpoint `/bills`) está fora do tier gratuito e devolve 403 — na
  prática, 100% das transações chegam com `bill_id` nulo. Por isso o
  agrupamento em faturas é feito pela data da compra, não pelo identificador
  de fatura do banco.
- **O ciclo de fechamento é uma convenção, não um dado.** `FATURA_DIA` (24)
  e `FATURA_FECHA` (17) em `app.js` estão fixos no código, seguindo o padrão
  do Nubank de fechar 7 dias antes do vencimento. Se o seu cartão tiver
  outras datas, é só mudar essas duas constantes. Compras feitas bem em cima
  do fechamento podem cair na fatura do mês vizinho — vale conferir contra a
  fatura real de vez em quando.
