"use strict";
/*
 * Leitura do estado para as funções de servidor: o blob do `app_state` mais
 * as linhas do cartão, já mapeadas e sem as pendentes duplicadas.
 *
 * Vive aqui, e não dentro de um endpoint, porque `/api/resumo` e
 * `/api/briefing` precisam exatamente do mesmo preparo. O que não pode ser
 * duplicado é a paginação: é o detalhe que, errado, some com transações em
 * silêncio — a conta continua fechando, só que com menos dados.
 */
const Core = require("../core.js");

/* Mesmas colunas que o navegador pede em app.js: `raw` fica de fora (é o
   payload inteiro da Pluggy) e dele só interessa o mês da fatura. */
const COLS = "transaction_id,date,description,amount_cents,tipo,status,category_pluggy,"
  + "fatura:raw->creditCardMetadata->>billForecastDate,"
  + "parcela:raw->creditCardMetadata->>installmentNumber,"
  + "total:raw->creditCardMetadata->>totalInstallments";

/* O PostgREST corta em 1000 linhas por requisição e o histórico passa disso;
   sem paginar, o resto sumiria da conta sem erro nenhum. */
async function lePluggyTx(supabase, uid) {
  let linhas = [];
  for (let de = 0; ; de += 1000) {
    const { data, error } = await supabase.from("pluggy_tx").select(COLS)
      .eq("user_id", uid).order("transaction_id").range(de, de + 999);
    if (error) throw error;
    linhas = linhas.concat(data || []);
    if (!data || data.length < 1000) return linhas;
  }
}

/*
 * O extrato da conta corrente, só dos últimos dias — ele serve à conferência
 * do briefing, não ao histórico, então não há por que paginar anos. A tabela
 * é outra de propósito: ver o comentário em `api/_pluggy.js`.
 *
 * Falha aqui não derruba o briefing. O extrato é melhoria; o resumo do dia
 * existia antes dele e continua valendo sem ele. Ficar sem briefing porque a
 * conferência quebrou seria trocar o essencial pelo acessório.
 */
async function leExtrato(supabase, uid, desdeISO) {
  try {
    const { data, error } = await supabase.from("pluggy_extrato")
      .select("transaction_id,date,description,amount_cents,tipo")
      .eq("user_id", uid).gte("date", desdeISO).order("date");
    if (error) throw error;
    return (data || []).map(Core.mapExtratoLinha);
  } catch (e) {
    console.log("extrato indisponível:", e && e.message);
    return [];
  }
}

/*
 * Devolve `{ S, pluggyTx, extrato }` pronto para o `core.js`, ou `null`
 * quando não há estado gravado. `null` e não um estado vazio: sem saldo
 * inicial nem lançamento manual, qualquer conta seria inventada, e é melhor
 * o chamador dizer que não há o que resumir do que publicar um número sem
 * lastro.
 */
async function leEstado(supabase, uid, hojeISO) {
  const { data: linha, error } = await supabase.from("app_state")
    .select("data").eq("user_id", uid).maybeSingle();
  if (error) throw error;
  if (!linha || !linha.data) return null;
  const desde = Core.addDays(hojeISO || Core.todayISO(), -30);
  return {
    S: linha.data,
    pluggyTx: Core.dedupPendentes((await lePluggyTx(supabase, uid)).map(Core.mapPluggyRow)),
    extrato: await leExtrato(supabase, uid, desde)
  };
}

module.exports = { COLS, lePluggyTx, leEstado };
