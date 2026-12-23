"use strict";
/*
 * Núcleo de domínio do AJÉ: datas, dinheiro, fatura de cartão e saldo.
 *
 * Existe separado do `app.js` porque esta lógica precisa rodar nos dois
 * lados — no navegador, para desenhar as telas, e no servidor
 * (`api/resumo.js`), para montar o resumo que o Esu manda por Telegram.
 * Reimplementar no servidor garantiria divergência: as regras de fatura são
 * cheias de caso descoberto na marra (parcelamento que quita dívida de outro
 * ciclo, duplicata PENDING/POSTED, ciclo de fechamento, crédito maior que o
 * débito) e duas cópias fatalmente andariam separadas.
 *
 * Nada aqui toca DOM, rede ou armazenamento, e nada guarda estado: o estado
 * (`S`, `pluggyTx`) entra por parâmetro. É o que permite o mesmo arquivo
 * servir o navegador e o Node sem build.
 */
var Core = (function () {

  /* ---------- dinheiro e datas ---------- */

  const brl = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
  const money = c => brl.format(c / 100);
  const inMoney = c => (c / 100).toFixed(2).replace(".", ",");
  const pad = n => String(n).padStart(2, "0");
  const iso = d => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  const parse = s => { const p = s.split("-").map(Number); return new Date(p[0], p[1] - 1, p[2]); };
  const todayISO = () => iso(new Date());
  const addDays = (s, n) => { const d = parse(s); d.setDate(d.getDate() + n); return iso(d); };
  function addMonths(s, n, baseDay) {
    const d = parse(s); const day = baseDay || d.getDate();
    const t = new Date(d.getFullYear(), d.getMonth() + n, 1);
    const last = new Date(t.getFullYear(), t.getMonth() + 1, 0).getDate();
    t.setDate(Math.min(day, last)); return iso(t);
  }
  const signed = t => t.tipo === "r" ? t.valor : -t.valor;

  /* ---------- categorias da Pluggy ---------- */

  /*
   * As categorias da Pluggy chegam em INGLÊS. A primeira versão deste mapa
   * usava nomes em português ("Supermercado", "Restaurante") e por isso não
   * casava com nada: toda compra importada caía no fallback, e a tela de
   * despesas por categoria mostrava o cartão inteiro como uma coisa só.
   * Os nomes abaixo foram tirados dos dados reais, não do palpite.
   *
   * O fallback é "out" (Outras despesas), não "car". Com o mapa
   * funcionando, "Cartão de crédito" passa a significar *encargo do
   * cartão* — IOF, juros, multa, renegociação —, e não "comprei alguma
   * coisa". Categoria nova desconhecida é uma compra como outra qualquer.
   */
  const PLUGGY_CAT_MAP = {
    /* comida */
    "Groceries": "mer", "Food delivery": "res", "Eating out": "res",
    /* saúde */
    "Pharmacy": "sau", "Wellness and fitness": "sau", "Health": "sau",
    /* transporte */
    "Taxi and ride-hailing": "tra", "Public transportation": "tra",
    "Bus tickets": "tra", "Car rental": "tra", "Gas stations": "tra",
    /* assinaturas e contas */
    "Digital services": "ass", "Telecommunications": "ass",
    /* lazer */
    "Leisure": "laz", "Tickets": "laz",
    /* casa */
    "Houseware": "mor",
    /* o que o cartão cobra por ser cartão — não é consumo */
    "Tax on financial operations": "car", "Interests charged": "car",
    "Late payment and overdraft costs": "car", "Loans and financing": "car",
    "Bank fees": "car", "Credit card fees": "car",
    /* consumo sem categoria própria no app */
    "Shopping": "out", "Online shopping": "out", "Clothing": "out",
    "Services": "out", "Insurance": "out", "Transfers": "out",
    "Transfer - PIX": "out"
  };
  const mapCategory = c => PLUGGY_CAT_MAP[c] || "out";

  function mapPluggyRow(row) {
    return {
      id: "pg-" + row.transaction_id, data: row.date, desc: row.description,
      valor: Math.abs(row.amount_cents), tipo: row.tipo, cat: mapCategory(row.category_pluggy),
      conta: "nubank", ok: row.status === "POSTED", imported: true, fatura: row.fatura || null,
      /* Qual parcela de quantas. Serve ao contador semanal: parcela de
         compra antiga não é gasto desta semana, e a primeira de um
         parcelamento novo precisa ser anunciada. */
      parcela: row.parcela ? Number(row.parcela) : null,
      total: row.total ? Number(row.total) : null,
      /* Só o crédito: "Parcelamento de Fatura" também vem como Credit card
         payment, mas é débito — parcela que entra na fatura e tem que somar. */
      pagamento: row.tipo === "r" && (row.category_pluggy === "Credit card payment" || /^pagamento recebido/i.test(row.description || ""))
    };
  }

  /*
   * A Pluggy às vezes emite um `transaction_id` NOVO ao confirmar uma
   * transação, em vez de atualizar a que estava PENDING — o upsert guarda as
   * duas e a compra entraria dobrado na fatura. Quando existe uma confirmada
   * idêntica (mesma data, descrição e valor), a pendente é essa sobra e sai.
   *
   * Compra repetida de verdade não é afetada: seis "Metro Rj" de R$ 7,90 no
   * mesmo dia vêm todas com o MESMO status. Por isso o desconto é contado —
   * para N pendentes e P confirmadas da mesma chave, só P pendentes saem.
   */
  function dedupPendentes(list) {
    const chave = t => t.data + "|" + t.desc + "|" + t.valor, confirmadas = {};
    for (const t of list) if (t.ok) confirmadas[chave(t)] = (confirmadas[chave(t)] || 0) + 1;
    return list.filter(t => {
      if (t.ok) return true;
      const k = chave(t);
      if (confirmadas[k] > 0) { confirmadas[k]--; return false; }
      return true;
    });
  }

  /* ---------- fatura ---------- */

  const FATURA_DIA = 24;    // dia do vencimento da fatura
  const FATURA_FECHA = 17;  // dia do fechamento (padrão Nubank: 7 dias antes do vencimento)
  /*
   * Vencimento da fatura em que uma compra feita em `dataISO` cai: até o dia
   * do fechamento entra na fatura deste mês; depois dele, só na do mês
   * seguinte. É só o fallback: a Pluggy diz o mês da fatura de cada
   * transação (creditCardMetadata.billForecastDate) e é ele que vale quando
   * vem — o dia do fechamento do Nubank varia de mês a mês, e a parcela de
   * compra antiga vem datada do fechamento, não do mês em que é cobrada.
   */
  const vencDe = t => t.fatura ? t.fatura + "-" + pad(FATURA_DIA) : faturaDe(t.data);
  function faturaDe(dataISO) {
    const base = dataISO.slice(0, 8) + pad(FATURA_DIA);
    return Number(dataISO.slice(8, 10)) <= FATURA_FECHA ? base : addMonths(base, 1, FATURA_DIA);
  }
  /* A fatura é paga pela conta corrente. "cc" é o id que o app cria por
     padrão, mas se essa conta tiver sido recriada com outro id o lançamento
     iria parar numa conta inexistente — sumindo da previsão da conta real. */
  const contaFatura = S => S.accounts.some(a => a.id === "cc") ? "cc"
    : (S.accounts.find(a => a.id !== "nubank") || S.accounts[0] || { id: "cc" }).id;

  /*
   * Uma fatura por mês de vencimento, somando as compras daquele ciclo.
   *
   * O agrupamento é por DATA (ou pelo mês que a Pluggy informa), não pelo
   * `billId`: no tier gratuito do Meu Pluggy o produto de faturas não está
   * liberado e nenhuma transação vem com `billId` preenchido. A data vem
   * sempre — inclusive nas parcelas futuras, que a Pluggy devolve com a data
   * do mês em que serão cobradas. É daí que saem as faturas futuras: não são
   * projeção nossa, são as parcelas já contratadas caindo no ciclo delas.
   *
   * O pagamento da fatura ("Pagamento recebido") fica de fora da soma: é o
   * outro lado do próprio lançamento "Fatura Nubank" na conta corrente, e
   * somá-lo contaria o dinheiro duas vezes. Estorno, IOF devolvido e crédito
   * de parcelamento continuam na soma — esses fazem parte da fatura.
   */
  function pluggyBillEntries(S, pluggyTx) {
    const byVenc = {};
    for (const t of pluggyTx) {
      if (t.pagamento) continue;
      const venc = vencDe(t);
      (byVenc[venc] = byVenc[venc] || []).push(t);
    }
    const T = todayISO(), conta = contaFatura(S);
    return Object.keys(byVenc).map(venc => {
      const group = byVenc[venc];
      /* Soma com sinal: compra aumenta a fatura, estorno/crédito abate. */
      const total = -group.reduce((s, t) => s + signed(t), 0);
      /*
       * Fatura nunca é receita: crédito maior que os débitos do ciclo
       * significa que não há nada a pagar, não que entrou dinheiro na conta
       * corrente. Um parcelamento deixa isso evidente — o "Crédito de
       * parcelamento" cai inteiro no ciclo atual, mas quita também dívida
       * que estava em outros ciclos (inclusive de acordo anterior, que some
       * dos dados). O excedente não é saldo a favor: já está contado nas
       * parcelas futuras.
       */
      if (total <= 0) return null;
      return {
        id: "fat-" + venc, data: venc, desc: "Fatura Nubank", valor: total,
        tipo: "d", cat: "car", conta, ok: venc <= T,
        imported: true, isFatura: true, count: group.length
      };
    }).filter(Boolean);
  }

  /* ---------- leitura ---------- */

  /*
   * São três visões sobre os mesmos dados, não uma, porque "todas as compras
   * individuais" e "o que desconta do saldo" não podem ser a mesma lista —
   * contar as compras do cartão E a fatura no vencimento duplicaria a
   * despesa:
   * - everyTx: união crua, pros lugares que precisam do fato real (guarda de
   *   categoria em uso, exportação CSV) mesmo que ele não apareça isolado.
   * - allTx: S.tx + a fatura agregada no lugar das compras — é o que entra
   *   no saldo e no fluxo de caixa.
   * - txs: allTx filtrado, exceto pra conta "nubank", onde mostra as compras
   *   individuais em vez da fatura.
   */
  const everyTx = (S, pluggyTx) => S.tx.concat(pluggyTx);

  /*
   * A Pluggy devolve o histórico inteiro do cartão, inclusive faturas
   * vencidas muito antes de o app começar a ser usado. Essas já saíram da
   * conta corrente antes do saldo inicial — somá-las de novo jogava dezenas
   * de milhares de reais de despesa no saldo.
   */
  const inicioControle = S => S.tx.reduce((m, t) => !m || t.data < m ? t.data : m, "");

  /*
   * A fatura do Nubank paga à mão — o lançamento que era a única forma de
   * registrar o cartão antes da sincronização.
   *
   * O casamento é pela DESCRIÇÃO nomear o cartão, e não pela categoria.
   * Categoria parecia o sinal certo — a geração de exemplo em app.js lança
   * "Fatura do cartão" em "car" —, mas nos dados reais ela erra nos DOIS
   * sentidos: a fatura do Nubank costuma acabar em "Moradia", junto das
   * outras contas do mês, e a fatura de OUTRO cartão costuma estar em
   * "Cartão de crédito". Pela categoria, o agregado do Nubank engoliria a
   * fatura de um cartão que não tem nada a ver com ele, apagando do saldo
   * uma dívida real — e sumir com um cartão inteiro, em silêncio, é pior do
   * que o problema que esta regra veio resolver.
   *
   * Fora da conta do cartão, porque dentro dela o lançamento é compra e não
   * pagamento. E não importado, porque o próprio agregado sintético se
   * chama "Fatura Nubank" e casaria com a regra.
   */
  const ehPagamentoFatura = t => !t.imported && t.tipo === "d"
    && t.conta !== "nubank" && /nubank/i.test(t.desc || "");

  /* As faturas que de fato contam, já sem as anteriores ao início do
     controle. */
  function faturasAtivas(S, pluggyTx) {
    const ini = inicioControle(S);
    return pluggyBillEntries(S, pluggyTx).filter(f => !ini || f.data >= ini);
  }

  /*
   * Uma cobrança por mês de fatura — e quando existem as duas, QUEM GANHA É
   * O LANÇAMENTO MANUAL.
   *
   * Contar as duas descontaria o mesmo dinheiro duas vezes, então uma tem de
   * sair. Durante um tempo saía a manual, e isso estava errado pelo motivo
   * que importa para saldo: o agregado sabe QUANTO a fatura é, mas só vira
   * realizado no dia do vencimento (`ok: venc <= hoje`); o lançamento manual
   * sabe QUANDO e QUANTO saiu da conta.
   *
   * Pagando adiantado abria-se um buraco. Em 22/12/2026 a fatura de 24/12 foi
   * paga: o lançamento de R$ 4.864,76 foi descartado e o agregado ainda não
   * valia, então por três dias o "Saldo hoje" marcou −R$ 4.436,77 com
   * R$ 338,91 no banco. Todo mês em que ele pagar antes do dia 24 o mesmo
   * buraco reaparece — e é justamente o número pelo qual ele decide gastar.
   *
   * Pelo mesmo motivo o manual vence também na projeção: um pagamento futuro
   * lançado à mão somava com o agregado e dobrava a fatura no mês seguinte.
   *
   * Mês sem lançamento manual segue com o agregado, que é o caso comum.
   */
  /*
   * A QUAL fatura um pagamento se refere: a do vencimento mais próximo da
   * data em que o dinheiro saiu, para frente ou para trás.
   *
   * O mês do calendário não serve, e é o que torna esta função necessária.
   * Pagar em 05/01 a fatura de 24/12 — atraso de onze dias, que já aconteceu
   * duas vezes aqui — marcaria JANEIRO como pago à mão: a fatura de dezembro
   * voltaria a ser contada junto com o pagamento, e a de janeiro sumiria da
   * projeção. Pelo vencimento mais próximo, 05/01 casa com 24/12 (12 dias)
   * e não com 24/01 (19), e 22/12 casa com 24/12 (2 dias) e não com 24/11.
   */
  const diasEntre = (a, b) => Math.abs(parse(a) - parse(b)) / 864e5;
  const faturaDoPagamento = dataISO => {
    const base = dataISO.slice(0, 8) + pad(FATURA_DIA);
    let melhor = base, dist = diasEntre(dataISO, base);
    for (const n of [-1, 1]) {
      const cand = addMonths(base, n, FATURA_DIA), d = diasEntre(dataISO, cand);
      if (d < dist) { melhor = cand; dist = d; }
    }
    return melhor.slice(0, 7);
  };
  const mesesPagosAMao = S => {
    const m = {};
    for (const t of S.tx) if (ehPagamentoFatura(t)) m[faturaDoPagamento(t.data)] = true;
    return m;
  };
  /* O descartado continua aparecendo na lista, com selo: é assim que se vê
     que a Pluggy calculou R$ 4.790,88 onde saíram R$ 4.864,76 da conta. */
  function substituidas(S, pluggyTx) {
    const aMao = mesesPagosAMao(S);
    return faturasAtivas(S, pluggyTx).filter(f => aMao[f.data.slice(0, 7)])
      .map(f => Object.assign({}, f, { substituida: true }));
  }
  function allTx(S, pluggyTx) {
    const aMao = mesesPagosAMao(S);
    return S.tx.concat(faturasAtivas(S, pluggyTx).filter(f => !aMao[f.data.slice(0, 7)]));
  }
  function txs(S, pluggyTx, c) {
    if (c === "nubank") return S.tx.filter(t => t.conta === "nubank").concat(pluggyTx);
    return allTx(S, pluggyTx).filter(t => c === "all" || t.conta === c);
  }

  /* ---------- saldo ---------- */

  const opening = (S, c) => S.accounts.filter(a => c === "all" || a.id === c).reduce((s, a) => s + a.saldoInicial, 0);
  function balanceBefore(S, pluggyTx, d, c, onlyOk) {
    let b = opening(S, c);
    for (const t of txs(S, pluggyTx, c)) if (t.data < d && (!onlyOk || t.ok)) b += signed(t);
    return b;
  }
  function realNow(S, pluggyTx, c) {
    let b = opening(S, c);
    for (const t of txs(S, pluggyTx, c)) if (t.ok) b += signed(t);
    return b;
  }
  function monthSeries(S, pluggyTx, y, m, c) {
    const ym = y + "-" + pad(m + 1), start = ym + "-01", n = new Date(y, m + 1, 0).getDate();
    const noMes = t => t.data.slice(0, 7) === ym;
    const list = txs(S, pluggyTx, c).filter(noMes), by = {};
    list.forEach(t => (by[t.data] = by[t.data] || []).push(t));
    /*
     * As faturas manuais que o agregado substituiu vêm FORA de `list`, de
     * propósito: `list` é o que conta, e quem soma por ela (placar e
     * despesas por categoria em app.js) voltaria a contar o mesmo dinheiro
     * duas vezes. Mas elas não podem simplesmente desaparecer da tela —
     * lançamento digitado que some sem explicação parece perda de dado, e é
     * pela linha dele que se chega ao botão de excluir. Quem exibe junta as
     * duas listas; quem soma usa só `list`.
     */
    const subs = substituidas(S, pluggyTx)
      .filter(t => noMes(t) && (c === "all" || t.conta === c));
    const openP = balanceBefore(S, pluggyTx, start, c, false);
    let proj = openP, real = balanceBefore(S, pluggyTx, start, c, true);
    const days = [];
    for (let d = 1; d <= n; d++) {
      const key = ym + "-" + pad(d); let ein = 0, eout = 0, rd = 0;
      for (const t of by[key] || []) { if (t.tipo === "r") ein += t.valor; else eout += t.valor; if (t.ok) rd += signed(t); }
      proj += ein - eout; real += rd;
      days.push({ key, d, ein, eout, proj, real, n: (by[key] || []).length });
    }
    return { ym, start, n, days, list, substituidas: subs, open: openP };
  }

  /* ---------- contador semanal ---------- */

  /*
   * Quanto já foi consumido nesta semana — cartão, pix e débito.
   *
   * Existe porque comprar no crédito esconde o custo: ele aparece na fatura
   * 20 a 50 dias depois, quando a decisão já não tem volta. O contador traz
   * o número para o dia da decisão, que é o único em que ele ainda muda
   * alguma coisa. O pix não tem essa defasagem, mas conta no mesmo teto:
   * quem decide o fim de semana decide o total, não o meio de pagamento.
   *
   * Mede COMPRA, não fatura. Pagar a fatura não é gastar — as compras já
   * foram contadas no dia de cada uma, e somar a liquidação dobraria tudo.
   */

  /* Contas de cartão. Hoje só o Nubank, o único sincronizado. Entrando
     outro, é aqui. */
  const CONTAS_CARTAO = ["nubank"];

  /*
   * Parcela de compra antiga NÃO é gasto desta semana. A 10/12 de uma compra
   * de dezembro passado chega datada deste mês porque é quando ela é
   * cobrada, mas o compromisso foi assumido meses atrás — e já está dentro
   * das faturas contratadas sobre as quais o teto foi calculado. Contá-la de
   * novo é contar duas vezes, e foi o que inflou uma semana de R$ 242,60
   * para R$ 363,50.
   *
   * A primeira parcela conta: ali o dinheiro é comprometido agora, e é o
   * impacto real no caixa do mês. O compromisso TOTAL vira aviso à parte —
   * ver `parcelamentos` abaixo.
   */
  /* Vale para o cartão e para a série manual criada com `rep: "p"`: nos dois
     casos "parcela 2 de 5" quer dizer que a decisão foi tomada numa semana
     que já passou. A regra era restrita ao cartão, e com pix e débito dentro
     do teto isso deixava a parcela do empréstimo do AP entrar como consumo
     — R$ 365 na semana de 16–22/11. */
  const ehParcelaAntiga = t => t.parcela > 1;

  /*
   * O que o cartão cobra POR SER cartão: IOF, juros, multa, rotativo,
   * renegociação. Não é consumo, e contar como consumo torna o teto inútil
   * como freio — não existe "deixar de gastar" um juro já cobrado.
   *
   * O caso que escancarou: numa semana o rotativo voltou e a Pluggy mandou
   * `Saldo em rotativo` e `Saldo em atraso` como DÉBITOS, com `Crédito de
   * rotativo` e `Crédito de atraso` de valor idêntico anulando os dois. O
   * contador olhava só `tipo === "d"`, somou os dois débitos e ignorou os
   * créditos: R$ 5.080,84 de rolagem de dívida viraram "compras da semana",
   * e um gasto real de R$ 677 apareceu como R$ 5.937.
   *
   * Eles não somem da mensagem — ganham linha própria. R$ 5.260 de encargo
   * é a informação mais importante da semana, só não é um gasto que se
   * possa cortar na semana seguinte.
   */
  const ehEncargoCartao = t => t.cat === "car";

  /*
   * Conta fixa: tem recorrência mensal. AP, condomínio, luz, internet e
   * IP TV são `rep: "m"`; gasto avulso não é.
   *
   * Fica fora do teto porque tem orçamento próprio — o teto mede o que se
   * decide gastar na semana, e não existe "deixar de pagar o condomínio".
   */
  const ehContaFixa = t => t.rep === "m";

  /*
   * SERVIÇO DE DÍVIDA: pagar fatura de cartão, parcela de empréstimo ou de
   * financiamento. Dinheiro de compromisso assumido antes, não de consumo
   * desta semana — e as compras que geraram a fatura já foram contadas no
   * dia de cada uma.
   *
   * Vai pela descrição porque a estrutura não distingue. A categoria não
   * serve: as faturas manuais foram lançadas ora em "Moradia", ora em
   * "Cartão de crédito", e as parcelas do empréstimo em "Outras receitas".
   * E as 12 parcelas do empréstimo do Nubank foram lançadas uma a uma, sem
   * `rep` e sem `parcela` — para a estrutura são compras avulsas, e sem esta
   * regra o dia 20 de cada mês apareceria com R$ 549,24 de consumo que não
   * existe, 86% do teto da semana.
   *
   * A palavra vale em qualquer posição: errar aqui joga R$ 5 mil para dentro
   * de um teto de R$ 635, enquanto um consumo chamado "fatura" ou
   * "empréstimo" não existe no histórico. O limite de palavra preserva
   * "Faturamento".
   */
  const ehServicoDeDivida = t =>
    /\b(fatura|empr[eé]stimo|emprestimos?|financiamento)\b/i.test(t.desc || "");

  /*
   * CONSUMO: o que o teto mede, em qualquer meio de pagamento.
   *
   * Era só cartão, porque a premissa era comprar só no crédito. Duas semanas
   * de pix e débito derrubaram a premissa: R$ 1.150 de gasto real com o
   * contador marcando R$ 0,00 numa delas. Um teto que ignora metade do
   * consumo não freia nada.
   *
   * Fica de fora o que não é decisão da semana: conta fixa, serviço de
   * dívida, encargo do cartão e parcela de compra antiga.
   */
  const ehConsumo = t => t.tipo === "d"
    && !t.pagamento && !t.isFatura && !ehParcelaAntiga(t)
    && !ehEncargoCartao(t) && !ehContaFixa(t) && !ehServicoDeDivida(t);

  /*
   * Semana de segunda a domingo, e não janela móvel de sete dias: "quanto
   * ainda posso gastar" só é respondível com um ponto de reinício. Janela
   * móvel nunca zera, e um número que nunca zera não vira decisão.
   */
  function semanaDe(hojeISO) {
    const dow = (parse(hojeISO).getDay() + 6) % 7;   /* 0 = segunda */
    return { de: addDays(hojeISO, -dow), ate: addDays(hojeISO, 6 - dow) };
  }

  /*
   * A primitiva: consumo num intervalo qualquer, em qualquer meio de
   * pagamento. O contador da semana corrente e o fechamento da semana
   * encerrada são o mesmo cálculo em datas diferentes — duas implementações
   * divergiriam na primeira regra nova (foi o que aconteceu entre o "ontem
   * você gastou" e o contador, e as duas linhas da mesma mensagem passaram
   * a discordar).
   */
  function gastoNoPeriodo(S, pluggyTx, de, ate) {
    const soma = l => l.reduce((s, t) => s + t.valor, 0);
    const doPeriodo = everyTx(S, pluggyTx).filter(t => t.data >= de && t.data <= ate);
    /* O encargo só existe no cartão, então o encontro de contas fica
       restrito a ele — crédito na conta corrente é salário ou estorno, e
       abater encargo com salário não faria sentido nenhum. */
    const noCartao = doPeriodo.filter(t =>
      CONTAS_CARTAO.indexOf(t.conta) >= 0 && !t.pagamento && !t.isFatura
      && !ehParcelaAntiga(t));

    const itens = doPeriodo.filter(ehConsumo);
    /*
     * Encargo LÍQUIDO: débitos menos os créditos que os anulam.
     *
     * Rolar dívida gera pares de mesmo valor — `Saldo em rotativo` como
     * débito e `Crédito de rotativo` como crédito. Somar só os débitos
     * transforma R$ 176 de multa e juros reais em R$ 5.260 de alarme falso,
     * e alarme falso é o que faz parar de ler o aviso.
     *
     * Limitação conhecida: a Pluggy classifica alguns créditos de
     * fechamento como "Transfers" em vez de "Bank fees", então eles não
     * entram neste encontro de contas e o líquido ainda sai um pouco acima
     * do real. Melhor errar para cima num número que é aviso.
     */
    const encargos = Math.max(0,
      soma(noCartao.filter(t => t.tipo === "d" && ehEncargoCartao(t)))
      - soma(noCartao.filter(t => t.tipo === "r" && ehEncargoCartao(t))));
    const teto = S.tetoSemanal || 0;
    const gasto = soma(itens);
    /*
     * Parcelamento aberto no período. Fica fora do `gasto` — lá entra só a
     * primeira parcela, que é o impacto no caixa — e vira aviso próprio,
     * porque o número que importa aqui é outro: o compromisso inteiro.
     *
     * Existe porque parcelar é o mecanismo que torna a dívida perpétua: a
     * cauda de parcelas só termina se parar de ser reabastecida, e um
     * compromisso de R$ 517 que aparece como R$ 172 no contador não soa
     * como o que é.
     */
    const parcelamentos = itens
      .filter(t => t.parcela === 1 && t.total > 1)
      .map(t => ({ desc: t.desc, parcelas: t.total, parcela: t.valor, total: t.valor * t.total }));
    return {
      de, ate, gasto, teto, encargos, compras: itens.length, parcelamentos, itens,
      resta: teto ? teto - gasto : null,
      estourou: teto ? gasto > teto : false
    };
  }

  function gastoDaSemana(S, pluggyTx, hojeISO) {
    const sem = semanaDe(hojeISO || todayISO());
    /* O teto mora no estado, e não no código: ele muda conforme a dívida
       encolhe, e mudar não pode exigir um deploy. Sem teto configurado o
       contador ainda informa o gasto — só não julga. */
    const r = gastoNoPeriodo(S, pluggyTx, sem.de, sem.ate);
    delete r.itens;   /* detalhe interno; quem exibe não precisa da lista */
    return r;
  }

  /*
   * O fechamento da semana que encerrou, para o briefing de segunda-feira.
   *
   * O contador diário responde "quanto ainda posso gastar". Isto responde
   * outra coisa: "como foi". A comparação com a semana anterior é o que faz
   * dele um fechamento e não um repeteco — sozinho, "R$ 877" não diz se a
   * coisa melhorou; ao lado de "anterior: R$ 85", diz.
   *
   * Devolve `null` fora de segunda-feira. O fechamento é um evento, não um
   * estado: repetido todo dia viraria ruído e a pessoa pararia de ler.
   */
  function fechamentoSemana(S, pluggyTx, hojeISO) {
    const hoje = hojeISO || todayISO();
    if (parse(hoje).getDay() !== 1) return null;

    const ate = addDays(semanaDe(hoje).de, -1);        /* domingo passado */
    const de = addDays(ate, -6);                       /* segunda passada */
    const r = gastoNoPeriodo(S, pluggyTx, de, ate);
    const anterior = gastoNoPeriodo(S, pluggyTx, addDays(de, -7), addDays(de, -1));

    /* Top 3 por categoria. A cauda raramente muda uma decisão, e a mensagem
       chega no Telegram — cada linha a mais custa atenção. */
    const porCat = {};
    for (const t of r.itens) porCat[t.cat] = (porCat[t.cat] || 0) + t.valor;
    /* O nome vem de `S.categories`, não de uma tabela aqui: a lista é do
       usuário e ele pode renomear. Sem correspondência, mostra o id — pior
       que o nome, melhor que uma linha em branco. */
    const nomeDe = id => ((S.categories || []).find(c => c.id === id) || {}).nome || id;
    const categorias = Object.keys(porCat)
      .map(cat => ({ cat, nome: nomeDe(cat), valor: porCat[cat] }))
      .sort((a, b) => b.valor - a.valor).slice(0, 3);

    delete r.itens;
    return Object.assign(r, {
      categorias,
      porDia: r.compras ? Math.round(r.gasto / 7) : 0,
      gastoAnterior: anterior.gasto,
      comprasAnterior: anterior.compras
    });
  }

  /* ---------- conferência com o extrato ---------- */

  /*
   * O extrato da conta corrente NÃO é razão.
   *
   * Ele não entra em saldo, fatura, projeção nem contador — serve a uma
   * pergunta só: saiu dinheiro da conta que não está lançado no app? Metade
   * do consumo sai por pix e débito, e só existe no app se ele digitar; o
   * que escapa só aparecia na conferência de domingo, com o extrato na mão.
   *
   * O razão continua sendo o que ele lança. Isto aqui é o alarme de que o
   * razão ficou incompleto — não uma segunda fonte de verdade que disputa
   * com a primeira.
   */
  const mapExtratoLinha = row => ({
    id: "ex-" + row.transaction_id, data: row.date, desc: row.description,
    valor: Math.abs(row.amount_cents), tipo: row.tipo
  });

  /*
   * Casa por VALOR e data próxima, nunca por descrição: o banco diz
   * "Pix enviado - FULANO DE TAL" onde ele escreveu "Weed". Valor em
   * centavos é exato e é o que não muda entre as duas fontes.
   *
   * A tolerância de dias existe porque ele lança no fim de semana o que
   * gastou na sexta. Três dias cobre isso sem inventar casamento: para dois
   * gastos diferentes se confundirem seria preciso valor idêntico ao centavo
   * dentro da mesma janela — e aí o aviso errado custa pouco, enquanto o
   * aviso que não veio custa um gasto invisível.
   *
   * Cada lançamento casa com um débito só. Sem isso, dois pix de R$ 50 na
   * mesma semana seriam ambos "já lançados" por causa de um único R$ 50
   * digitado.
   */
  /*
   * Os três números abaixo saíram de uma rodada contra o extrato real de
   * dezembro, não de palpite. Na primeira versão — valor exato, 3 dias, sem
   * compensar nada — dos 10 avisos **9 eram falsos positivos**, e aviso que
   * erra 9 em 10 ensina a ignorar a seção inteira.
   */

  /* Cinco dias, não três: a fatura paga em 18/12 estava lançada em 22/12 e
     ficava de fora por um dia. */
  const TOLERANCIA_DIAS = 5;

  /* Um real de folga no valor. Ele lança a conta fixa redonda e o banco
     cobra o centavo: Luz R$ 110,00 contra R$ 109,66, AP R$ 1.860,00 contra
     R$ 1.860,19, Santander R$ 5.632,00 contra R$ 5.631,99 — três avisos
     falsos por 54 centavos somados. Um real é pouco para confundir dois
     gastos diferentes e suficiente para o arredondamento de quem digita. */
  const TOLERANCIA_CENTAVOS = 100;

  /*
   * PIX NO CRÉDITO não é saída da conta.
   *
   * O Nubank registra dois lançamentos no mesmo dia e no mesmo valor: a
   * transferência enviada e um "Valor adicionado na conta por cartão de
   * crédito". O dinheiro veio do cartão e vai cobrado na fatura — onde já é
   * contado. Tratar a saída como gasto da conta pediria que ele lançasse o
   * que o cartão já traz, e dobraria o gasto se ele obedecesse.
   *
   * O crédito tem de ser identificado PELA DESCRIÇÃO, e isto custou caro
   * para aprender: compensar qualquer crédito de mesmo valor no mesmo dia
   * comeu um gasto real. Em 09/12 saíram R$ 300 para a psiquiatra e no mesmo
   * dia entraram R$ 300 de outra pessoa — a regra genérica deu os dois como
   * anulados e o único aviso verdadeiro do mês sumiu. Falso negativo é pior
   * que falso positivo: não há como notar o que não foi dito.
   *
   * "Valor adicionado..." é string de sistema do Nubank, não texto que ele
   * digita — por isso casar por ela aqui é seguro, ao contrário do que vale
   * para os lançamentos manuais.
   */
  const ehCreditoDeCobertura = e => /valor adicionado/i.test(e.desc || "");
  function semPixNoCredito(extrato) {
    const creditos = extrato.filter(e => e.tipo === "r" && ehCreditoDeCobertura(e));
    const usado = creditos.map(() => false);
    return extrato.filter(e => {
      if (e.tipo !== "d") return true;
      const i = creditos.findIndex((c, idx) => !usado[idx]
        && c.valor === e.valor && c.data === e.data);
      if (i < 0) return true;
      usado[i] = true;
      return false;
    });
  }

  function naoLancados(S, extrato, de, ate) {
    const saidas = semPixNoCredito(extrato || [])
      .filter(e => e.tipo === "d" && e.data >= de && e.data <= ate)
      .sort((a, b) => (a.data < b.data ? -1 : a.data > b.data ? 1 : 0));
    /* Lançamento de cartão não aparece no extrato da conta: a fatura sai
       inteira, de uma vez, no dia do pagamento. */
    const candidatos = S.tx.filter(t => t.tipo === "d" && !t.imported
      && CONTAS_CARTAO.indexOf(t.conta) < 0);
    const usado = candidatos.map(() => false);
    const falta = [];
    for (const e of saidas) {
      let achou = -1;
      for (let i = 0; i < candidatos.length; i++) {
        if (usado[i]) continue;
        if (Math.abs(candidatos[i].valor - e.valor) > TOLERANCIA_CENTAVOS) continue;
        if (diasEntre(candidatos[i].data, e.data) <= TOLERANCIA_DIAS) { achou = i; break; }
      }
      if (achou >= 0) usado[achou] = true; else falta.push(e);
    }
    return falta;
  }

  /* ---------- resumo diário ---------- */

  /*
   * O que o Esu manda por Telegram todo dia.
   *
   * "Quanto posso gastar na semana" é o MENOR saldo previsto entre hoje e o
   * fim do mês SEGUINTE, dividido pelas semanas dessa mesma janela — e não o
   * saldo do último dia. A diferença importa: com a fatura vencendo no dia
   * 24, o saldo mergulha no meio do mês e volta a subir com o salário.
   * Dividir o saldo final deixaria gastar dinheiro que não existe no dia 24;
   * dividir o menor ponto respeita o vale.
   *
   * Piso e divisor saem da MESMA janela de propósito. Usar o piso dos dois
   * meses com as semanas de um só daria um ritmo que consome toda a folga
   * até o dia 1º — e no fim do mês seria pior ainda: com "1 semana
   * restante" o número liberaria de uma vez o buffer que tem de durar o mês
   * inteiro.
   */
  function resumoDiario(S, pluggyTx, hojeISO, extrato) {
    const hoje = hojeISO || todayISO();
    const ontem = addDays(hoje, -1);

    /* Gastos saem de everyTx (fatos crus), não de allTx: interessa a compra
       que foi feita, não o agregado da fatura — que cai no vencimento e não
       no dia em que se gastou.

       Pagar a fatura também não é gastar: as compras já foram contadas no
       dia de cada uma, e somar a liquidação inflava o total do dia. Só vale
       descartar onde a Pluggy cobre o ciclo; fora disso o lançamento manual
       é o único registro daquela despesa. */
    /*
     * A parcela antiga só some daqui quando vem do CARTÃO, e a diferença é
     * de caixa: a parcela do cartão não sai da conta no dia em que é
     * datada — ela está dentro da fatura, que sai inteira no dia 24. Já a
     * parcela de série manual (`rep: "p"`) sai da conta naquele dia mesmo.
     *
     * Tratar as duas igual fazia R$ 365 do empréstimo do AP saírem da conta
     * em 30/12 sem aparecer em lugar nenhum da mensagem — nem no consumo,
     * nem no "fora do teto". Some do olho de quem lê, e some logo o tipo de
     * gasto que o plano inteiro existe para vigiar.
     *
     * No teto a regra continua valendo para as duas (ver `ehConsumo`): lá a
     * pergunta é "foi decisão desta semana?", e não foi em nenhum dos casos.
     */
    /* O pagamento da fatura lançado à mão FICA. Ele era descartado aqui
       enquanto o agregado da Pluggy mandava no saldo — descartar os dois
       lados era coerente. Agora que é o lançamento manual que desconta do
       saldo (ver `allTx`), escondê-lo faria a mensagem dizer que nada saiu
       da conta num dia em que saíram R$ 4.864,76. Ele não é consumo, então
       `ehConsumo` o manda para a linha "fora do teto", que é onde a verdade
       cabe sem estragar o contador. */
    const doDia = everyTx(S, pluggyTx).filter(t => t.data === ontem && t.tipo === "d"
      && !t.pagamento && !(t.imported && ehParcelaAntiga(t)));

    /*
     * "Ontem" mede CONSUMO, igual ao contador — não o caixa do dia.
     *
     * Media o caixa, e isso fazia a mensagem se contradizer. No ensaio de
     * segunda 21/12: o fechamento da semana dava R$ 125,00 e três linhas
     * abaixo vinha "Ontem você gastou R$ 2.349,24", sendo que o dia 20 está
     * DENTRO daquela semana. Eram o AP e a parcela do empréstimo. Quem lê
     * faz a conta, vê que não bate e passa a duvidar dos dois números.
     *
     * O dinheiro que saiu não some: vira linha própria, rotulada, porque
     * conta fixa e parcela também são fato do dia — só não são decisão
     * que o teto governe.
     */
    const consumoDoDia = doDia.filter(ehConsumo);
    const gastos = consumoDoDia.reduce((s, t) => s + t.valor, 0);
    const foraDoTeto = doDia.filter(t => !ehConsumo(t)).reduce((s, t) => s + t.valor, 0);
    const itens = consumoDoDia.slice().sort((a, b) => b.valor - a.valor)
      .map(t => ({ desc: t.desc, valor: t.valor, cat: t.cat, importado: !!t.imported }));

    /*
     * Os últimos cinco gastos, de qualquer dia até hoje — não só os de ontem.
     *
     * Existe por dois motivos. O primeiro é que "ontem" pode ter sido um dia
     * sem gasto, e a mensagem ficava sem nenhuma linha de compra. O segundo,
     * mais importante, é que a data da compra mais recente denuncia dado
     * velho: a Pluggy entrega o cartão com um dia e meio de atraso, e o
     * horário do último sync sozinho sempre parece fresco. Ver a última
     * compra com a data dela deixa claro o quanto da realidade já chegou.
     *
     * Mesmo recorte do consumo de ontem (`ehConsumo`), para as duas metades
     * da mensagem não se contradizerem — pagamento de fatura já cai fora
     * por `ehServicoDeDivida`, que o pega pela descrição. Datas depois de
     * hoje ficam de fora: parcela futura não é gasto feito. Mais recente
     * primeiro; no mesmo dia, o maior.
     */
    const ultimos = everyTx(S, pluggyTx)
      .filter(t => t.data <= hoje && t.valor > 0 && ehConsumo(t))
      .sort((a, b) => (a.data < b.data ? 1 : a.data > b.data ? -1 : b.valor - a.valor))
      .slice(0, 5)
      .map(t => ({ data: t.data, desc: t.desc, valor: t.valor, cat: t.cat, importado: !!t.imported }));

    const d = parse(hoje), ser = monthSeries(S, pluggyTx, d.getFullYear(), d.getMonth(), "all");
    /*
     * A janela passa do fim do mês porque compra no crédito não sai da conta
     * no mês em que é feita: depois do fechamento (dia 17) ela só vence em
     * 24 do mês seguinte. Olhando só até 31/10, o orçamento ignorava
     * justamente a consequência do gasto desta semana — e quem compra no
     * crédito gasta sempre assim.
     *
     * O mês seguinte vem pelo dia 1 (`addMonths` sobre "...-01") porque
     * `getMonth() + 1` em dezembro daria o mês 13 e um "2026-13" como
     * chave.
     */
    const p = parse(addMonths(hoje.slice(0, 8) + "01", 1));
    const prox = monthSeries(S, pluggyTx, p.getFullYear(), p.getMonth(), "all");
    /* Emendar as duas séries é seguro: `monthSeries` abre cada mês com
       `balanceBefore`, então a abertura do mês seguinte é exatamente o
       fechamento deste. */
    /* Começa em hoje, não no dia 1: o que já passou não limita o que ainda
       dá para gastar. */
    const janela = ser.days.slice(d.getDate() - 1).concat(prox.days);
    let menor = janela[0];
    for (const dia of janela) if (dia.proj < menor.proj) menor = dia;

    const diasRestantes = janela.length;
    const semanasRestantes = Math.max(1, Math.ceil(diasRestantes / 7));
    /* Saldo negativo dividido por semanas daria um "pode gastar" negativo,
       que não quer dizer nada — nesse caso a resposta é o rombo, não um
       orçamento. */
    const vermelho = menor.proj < 0;

    return {
      hoje, ontem, gastos, itens, ultimos, foraDoTeto,
      /* Sete dias e não trinta: é a janela que ele consegue reconstruir de
         memória. Mais que isso vira arqueologia, e aviso que não dá para
         resolver hoje é aviso que se aprende a ignorar. */
      naoLancados: naoLancados(S, extrato, addDays(hoje, -7), hoje),
      menorSaldo: menor.proj,
      menorSaldoEm: menor.key,
      saldoFimDoMes: ser.days[ser.n - 1].proj,
      fimDaJanela: janela[janela.length - 1].key,
      semana: gastoDaSemana(S, pluggyTx, hoje),
      fechamento: fechamentoSemana(S, pluggyTx, hoje),
      diasRestantes, semanasRestantes,
      porSemana: vermelho ? 0 : Math.floor(menor.proj / semanasRestantes),
      vermelho
    };
  }

  /* Texto pronto para o Telegram. Fica aqui, e não no Esu, para o agente não
     precisar saber formatar dinheiro em pt-BR nem conhecer as regras. */
  function resumoTexto(r) {
    const ddmm = k => k.slice(8, 10) + "/" + k.slice(5, 7);
    const linhas = [];

    /*
     * O fechamento abre a mensagem de segunda-feira: é o único dia em que
     * existe, e enterrá-lo embaixo do gasto de ontem — que numa segunda é
     * o domingo, quase sempre pequeno — desperdiçaria o momento em que a
     * informação ainda pode mudar a semana que começa.
     */
    const f = r.fechamento;
    if (f && (f.gasto || f.teto)) {
      linhas.push("Fechamento de " + ddmm(f.de) + " a " + ddmm(f.ate));
      linhas.push(f.teto
        ? money(f.gasto) + " de " + money(f.teto) + " — "
          + (f.estourou ? "estourou " + money(-f.resta) : "sobraram " + money(f.resta)) + "."
        : money(f.gasto) + " de consumo.");
      if (f.categorias.length) {
        linhas.push("• " + f.categorias.map(c => c.nome + " " + money(c.valor)).join(" · "));
      }
      /* A comparação é o que faz disto um fechamento: sozinho, um número
         não diz se a coisa melhorou. */
      linhas.push("• " + f.compras + " compras, " + money(f.porDia) + "/dia"
        + " · semana anterior: " + money(f.gastoAnterior));
      /* Fora do teto, mas em destaque: é o custo de ter financiado, e
         costuma ser maior que tudo que se gastou comprando. */
      if (f.encargos) {
        linhas.push("• Encargos do cartão: " + money(f.encargos)
          + " — juros, rotativo ou atraso, fora do teto.");
      }
      for (const p of f.parcelamentos.slice(0, 2)) {
        linhas.push("• Parcelamento aberto: " + p.desc + " em " + p.parcelas
          + "× (" + money(p.total) + ")");
      }
      linhas.push("");
    }

    linhas.push(r.gastos > 0
      ? "Ontem você gastou " + money(r.gastos) + "."
      : "Ontem não houve consumo registrado.");

    /* A data vai em cada linha porque os cinco não são todos de ontem: sem
       ela, uma compra de quatro dias atrás pareceria de ontem. */
    if (r.ultimos && r.ultimos.length) {
      linhas.push(r.ultimos.length === 1 ? "Último gasto:" : "Últimos " + r.ultimos.length + " gastos:");
      for (const i of r.ultimos) linhas.push("• " + ddmm(i.data) + " " + i.desc + " — " + money(i.valor));
    }

    /* O que saiu da conta sem ser consumo. Vai junto porque o dia 20, com
       AP e parcela do empréstimo, é um fato grande demais para a mensagem
       omitir — e rotulado porque senão volta a parecer que contradiz o
       contador. */
    if (r.foraDoTeto > 0) {
      linhas.push("• Fora do teto: " + money(r.foraDoTeto) + " em contas fixas e dívida.");
    }

    /* O que resta na semana vem antes do saldo porque é o único número que
       ainda muda uma decisão hoje. O saldo projetado informa; o resto da
       semana freia. */
    const s = r.semana;
    if (s && (s.teto || s.gasto)) {
      /* O período vai explícito porque a mensagem chega todo dia: sem ele,
         na segunda não dá para saber se o valor zerado é semana nova ou
         semana parada, e no domingo não dá para saber quanto ainda falta
         durar. */
      const periodo = "Semana (" + ddmm(s.de) + " a " + ddmm(s.ate) + "): ";
      linhas.push(s.teto
        ? periodo + money(s.gasto) + " de " + money(s.teto) + " — "
          + (s.estourou ? "estourou " + money(-s.resta) : "restam " + money(s.resta)) + "."
        : periodo + money(s.gasto) + " de consumo.");

      /* Parcelar é o que torna a dívida perpétua, então o aviso vem logo
         depois do contador — e mostra o compromisso inteiro, não a parcela,
         porque é o total que a decisão de parcelar realmente custou. */
      /* No dia a dia o encargo também aparece, porque é dinheiro saindo que
         o teto não mostra — e porque rotativo que volta precisa ser visto no
         dia, não só no fechamento de segunda. */
      if (s.encargos) {
        linhas.push("Atenção: " + money(s.encargos)
          + " de encargos do cartão nesta semana (fora do teto).");
      }
      for (const p of s.parcelamentos.slice(0, 2)) {
        linhas.push("Atenção: parcelamento novo — " + p.desc + " em " + p.parcelas
          + "× (" + money(p.total) + " no total).");
      }
      if (s.parcelamentos.length > 2) {
        linhas.push("E mais " + (s.parcelamentos.length - 2) + " parcelamento(s) nesta semana.");
      }
    }

    if (r.vermelho) {
      linhas.push("Atenção: o saldo fica negativo em " + ddmm(r.menorSaldoEm) +
        " (" + money(r.menorSaldo) + ").");
    } else {
      /*
       * `porSemana` só aparece sem teto configurado, porque os dois são
       * orçamentos semanais e responder duas coisas diferentes à mesma
       * pergunta não ajuda ninguém a decidir:
       *
       * - `porSemana` divide o menor saldo pelas semanas que faltam —
       *   responde "até onde posso ir antes de o saldo mínimo zerar".
       * - `tetoSemanal` vem do plano inteiro (renda menos fixos menos
       *   compromissos) — responde "quanto cabe de forma sustentável".
       *
       * Juntas chegaram a divergir 3,5× na mesma mensagem. Quem definiu um
       * teto já respondeu à pergunta; o menor saldo continua aparecendo,
       * mas como indicador de risco, que é o papel dele.
       */
      if (!(s && s.teto)) {
        /* A data em vez de "o fim do mês": a janela passa de um mês, e dizer
           "o fim do mês" mentiria sobre o prazo que o número cobre. */
        linhas.push("Dá para gastar " + money(r.porSemana) + " por semana até " +
          ddmm(r.fimDaJanela) + ".");
      }
      linhas.push("Menor saldo previsto: " + money(r.menorSaldo) + " em " +
        ddmm(r.menorSaldoEm) + ".");
    }

    /*
     * A conferência fecha a mensagem, e não abre, de propósito: ela fala do
     * passado e as linhas acima falam do que ainda dá para decidir hoje.
     *
     * Três itens no máximo. A lista existe para ser resolvida numa sentada;
     * dez linhas de pendência viram parede e ninguém lança nenhuma.
     */
    const falta = r.naoLancados || [];
    if (falta.length) {
      linhas.push("");
      linhas.push("Saiu da conta e não está lançado:");
      for (const e of falta.slice(0, 3)) {
        linhas.push("• " + ddmm(e.data) + " — " + e.desc + " " + money(e.valor));
      }
      if (falta.length > 3) linhas.push("E mais " + (falta.length - 3) + ".");
    }
    return linhas.join("\n");
  }

  return {
    money, inMoney, pad, iso, parse, todayISO, addDays, addMonths, signed,
    PLUGGY_CAT_MAP, mapCategory, mapPluggyRow, dedupPendentes,
    FATURA_DIA, FATURA_FECHA, faturaDe, vencDe, contaFatura, pluggyBillEntries,
    everyTx, inicioControle, ehPagamentoFatura, faturasAtivas,
    substituidas, allTx, txs,
    opening, balanceBefore, realNow, monthSeries,
    CONTAS_CARTAO, ehConsumo, ehContaFixa, ehServicoDeDivida,
    mapExtratoLinha, naoLancados,
    semanaDe, gastoNoPeriodo, gastoDaSemana,
    fechamentoSemana,
    resumoDiario, resumoTexto
  };
})();

/* No navegador o `var Core` acima já basta; no Node, exporta. */
if (typeof module !== "undefined" && module.exports) module.exports = Core;
