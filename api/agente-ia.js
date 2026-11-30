// api/agente-ia.js
// Motor de Decisão Institucional Multi-Ativos (WIN$, XAUUSD, BTCUSD)
// Lê telemetria_orderflow no Supabase, aplica regras de Order Flow + IA e grava o sinal.

export default async function handler(req, res) {
  // Libera CORS para chamadas do Painel Web e Cron Jobs externos
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const SUPABASE_URL = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return res.status(500).json({
      ok: false,
      erro: 'Variáveis SUPABASE_URL e SUPABASE_ANON_KEY não configuradas na Vercel.'
    });
  }

  const headers = {
    'apikey': SUPABASE_KEY,
    'Authorization': `Bearer ${SUPABASE_KEY}`,
    'Content-Type': 'application/json',
    'Prefer': 'return=representation'
  };

  try {
    // 1. Busca a telemetria atual dos 3 ativos no Supabase
    const respGet = await fetch(`${SUPABASE_URL}/rest/v1/telemetria_orderflow?select=*`, {
      method: 'GET',
      headers
    });

    if (!respGet.ok) {
      const txtErro = await respGet.text();
      throw new Error(`Falha ao ler telemetria_orderflow: ${txtErro}`);
    }

    const ativos = await respGet.json();
    const resultados = [];
    const agoraMs = Date.now();

    // Calcula hora atual em Brasília (UTC-3)
    const agoraBrt = new Date(agoraMs - 3 * 60 * 60 * 1000);
    const horaBrt = agoraBrt.getUTCHours();
    const minBrt = agoraBrt.getUTCMinutes();
    const minutosDiaBrt = horaBrt * 60 + minBrt;

    for (const row of ativos) {
      const simbolo = row.ativo;
      const preco = Number(row.preco_atual || 0);
      const poc = Number(row.preco_poc || 0);
      const delta = Number(row.delta_liquido || 0);
      const zScore = Number(row.z_score || 0);
      const imbRatio = Number(row.imbalance_ratio || 0);
      const imbLado = (row.imbalance_lado || 'NEUTRO').toUpperCase();
      const sweep = (row.sweep_status || 'AGUARDANDO').toUpperCase();

      const atualizadoMs = row.atualizado_em ? new Date(row.atualizado_em).getTime() : 0;
      const idadeSegundos = Math.floor((agoraMs - atualizadoMs) / 1000);

      let sinal = 'AGUARDANDO';
      let confianca = 0;
      let motivo = '';

      // 2. Verifica se o MetaTrader 5 está enviando dados ao vivo (tolerância de 180s)
      if (!atualizadoMs || idadeSegundos > 180 || preco <= 0) {
        sinal = 'AGUARDANDO';
        confianca = 0;
        motivo = `MT5 offline ou sem ticks recentes (${idadeSegundos > 9999 ? 'sem conexão' : idadeSegundos + 's atrás'}).`;
      } else {
        // 3. Filtro de Sessão por Ativo
        let dentroSessao = true;
        if (simbolo === 'WIN$') {
          // Pregão B3: 09:05 (545 min) às 17:30 (1050 min) Brasília
          if (minutosDiaBrt < 545 || minutosDiaBrt > 1050) {
            dentroSessao = false;
            motivo = 'Fora da janela operacional B3 (09:05 - 17:30 BRT).';
          }
        } else if (simbolo === 'XAUUSD') {
          // Janela de alta liquidez Ouro: 04:00 às 18:00 BRT (Londres + NY)
          if (minutosDiaBrt < 240 || minutosDiaBrt > 1080) {
            dentroSessao = false;
            motivo = 'Baixa liquidez asiática no Ouro (aguardando Londres/NY).';
          }
        }

        if (dentroSessao) {
          // Tolerância de proximidade ao POC por ativo
          const tolPoc = simbolo === 'WIN$' ? 75 : (simbolo === 'XAUUSD' ? 1.50 : 60.0);
          const distPoc = Math.abs(preco - poc);
          const pertoDoPoc = distPoc <= tolPoc;

          // REGRA A: Filtro Anti-Armadilha (1º Sweep sem volume institucional)
          if (sweep === 'FAKE_SWEEP_SKIP') {
            sinal = 'AGUARDANDO';
            confianca = 25;
            motivo = 'SKIP: 1º Sweep detectado sem agressão no Footprint (apenas stops). Aguardando 2º teste.';
          }
          // REGRA B: Reversão Real no 2º Sweep + Defesa no POC + Imbalance >= 300%
          else if (sweep === 'REAL_REVERSAL' && pertoDoPoc && imbLado === 'BUY_IMB' && imbRatio >= 3.0 && delta > 0) {
            sinal = 'COMPRA';
            confianca = Math.min(96, Math.round(78 + (imbRatio * 3) + Math.abs(zScore) * 4));
            motivo = `COMPRA INSTITUCIONAL: 2º Sweep defendido no POC (${poc}) + Buy Imbalance ${imbRatio.toFixed(1)}x + Delta +${delta}.`;
          }
          else if (sweep === 'REAL_REVERSAL' && pertoDoPoc && imbLado === 'SELL_IMB' && imbRatio >= 3.0 && delta < 0) {
            sinal = 'VENDA';
            confianca = Math.min(96, Math.round(78 + (imbRatio * 3) + Math.abs(zScore) * 4));
            motivo = `VENDA INSTITUCIONAL: 2º Sweep rejeitado no POC (${poc}) + Sell Imbalance ${imbRatio.toFixed(1)}x + Delta ${delta}.`;
          }
          // REGRA C: Rompimento limpo em Vácuo de Liquidez (LVN)
          else if (sweep === 'VACUO_LVN' && imbLado === 'BUY_IMB' && delta > 0 && zScore >= 0.8) {
            sinal = 'COMPRA';
            confianca = Math.min(90, Math.round(72 + imbRatio * 2.5));
            motivo = `CONTINUAÇÃO EM VÁCUO (LVN): Rompimento acima do POC com Buy Imbalance ${imbRatio.toFixed(1)}x.`;
          }
          else if (sweep === 'VACUO_LVN' && imbLado === 'SELL_IMB' && delta < 0 && zScore <= -0.8) {
            sinal = 'VENDA';
            confianca = Math.min(90, Math.round(72 + imbRatio * 2.5));
            motivo = `CONTINUAÇÃO EM VÁCUO (LVN): Queda livre abaixo do POC com Sell Imbalance ${imbRatio.toFixed(1)}x.`;
          }
          // REGRA D: Confluência Padrão POC + Imbalance + Z-Score esticado
          else if (pertoDoPoc && imbLado === 'BUY_IMB' && imbRatio >= 3.0 && zScore <= -1.2) {
            sinal = 'COMPRA';
            confianca = 84;
            motivo = `DEFESA NO POC (${poc}): Absorção vendedora + Buy Imbalance ${imbRatio.toFixed(1)}x (Z-Score ${zScore.toFixed(2)}).`;
          }
          else if (pertoDoPoc && imbLado === 'SELL_IMB' && imbRatio >= 3.0 && zScore >= 1.2) {
            sinal = 'VENDA';
            confianca = 84;
            motivo = `DEFESA NO POC (${poc}): Absorção compradora + Sell Imbalance ${imbRatio.toFixed(1)}x (Z-Score +${zScore.toFixed(2)}).`;
          }
          // REGRA E: Sem confluência completa -> Aguardar
          else {
            sinal = 'AGUARDANDO';
            confianca = pertoDoPoc ? 45 : 20;
            motivo = pertoDoPoc
              ? `Preço testando POC (${poc}), aguardando Imbalance >= 3.0x (atual: ${imbRatio.toFixed(1)}x).`
              : `Equilíbrio fora do POC (${poc}). Delta: ${delta >= 0 ? '+' + delta : delta} | Z-Score: ${zScore.toFixed(2)}.`;
          }
        }
      }

      // 4. Atualiza o veredito da IA na tabela telemetria_orderflow
      await fetch(`${SUPABASE_URL}/rest/v1/telemetria_orderflow?ativo=eq.${encodeURIComponent(simbolo)}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          sinal_ia: sinal,
          confianca_ia: confianca,
          motivo_ia: motivo
        })
      });

      resultados.push({ ativo: simbolo, sinal, confianca, motivo });
    }

    return res.status(200).json({
      ok: true,
      timestamp: new Date().toISOString(),
      analises: resultados
    });

  } catch (err) {
    return res.status(500).json({
      ok: false,
      erro: err.message
    });
  }
}
