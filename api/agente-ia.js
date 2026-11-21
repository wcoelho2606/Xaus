export default async function handler(req, res) {
  const SUPABASE_URL = process.env.SUPABASE_URL || "https://mnnjdxtqurcamyjbxbnz.supabase.co";
  const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || "sb_publishable_298sbZg8l7mnS1wub9oyqg_GIhTwHXb";
  const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

  try {
    // 1. Lê o estado atual do mercado enviado pelo MT5 no Supabase
    const getRes = await fetch(`${SUPABASE_URL}/rest/v1/radar_xaus?id=eq.1&select=*`, {
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`
      }
    });
    const rows = await getRes.json();
    if (!rows || !rows.length) {
      return res.status(404).json({ error: "Linha id=1 não encontrada no Supabase" });
    }
    const dados = rows[0];

    // Regra quantitativa de apoio (usada como referência e fallback)
    const btcZ = Number(dados.btc_zscore || 0);
    const btcScore = Number(dados.btc_score || 0);
    const btcFlow = (dados.btc_absorcao || "NEUTRO").toUpperCase();
    const btcSinal = (dados.btc_sinal || "NEUTRO").toUpperCase();

    let decisao = {
      ia_permissao: "BLOQUEADO",
      ia_ativo_alvo: "NENHUM",
      ia_estrategia: "SCALP_REVERSAO",
      ia_confianca: 0,
      ia_justificativa: "Aguardando elasticidade de Z-Score ou absorção no BTCUSD."
    };

    // Avaliação rápida para fallback ou pré-filtro
    if (btcSinal === "COMPRA" || btcFlow === "ABSORBED_BUY" || (btcZ <= -1.55 && btcZ >= -3.5)) {
      decisao = {
        ia_permissao: "LIBERADO_COMPRA",
        ia_ativo_alvo: "BTCUSD",
        ia_estrategia: "REVERSAO_POC",
        ia_confianca: Math.min(95, Math.max(72, Math.round(btcScore))),
        ia_justificativa: `Elasticidade de compra detectada no BTCUSD (Z-Score ${btcZ.toFixed(2)}, Flow ${btcFlow}, POC ${dados.btc_poc}).`
      };
    } else if (btcSinal === "VENDA" || btcFlow === "ABSORBED_SELL" || (btcZ >= 1.55 && btcZ <= 3.5)) {
      decisao = {
        ia_permissao: "LIBERADO_VENDA",
        ia_ativo_alvo: "BTCUSD",
        ia_estrategia: "REVERSAO_POC",
        ia_confianca: Math.min(95, Math.max(72, Math.round(btcScore))),
        ia_justificativa: `Elasticidade de venda detectada no BTCUSD (Z-Score ${btcZ.toFixed(2)}, Flow ${btcFlow}, POC ${dados.btc_poc}).`
      };
    }

    // 2. Consulta o Gemini com critérios mais ágeis para scalping no BTCUSD
    if (GEMINI_API_KEY) {
      const prompt = `Você é um motor quantitativo institucional de scalping M1. Analise os dados atuais e responda APENAS em JSON válido (sem markdown):
Dados atuais:
- BTCUSD: Score=${btcScore}, Z-Score=${btcZ}, Sinal_MT5=${btcSinal}, OrderFlow=${btcFlow}, POC=${dados.btc_poc}
- XAUUSD: Score=${dados.xau_score}, Z-Score=${dados.xau_zscore}, Sinal_MT5=${dados.xau_sinal}, OrderFlow=${dados.xau_absorcao}
- XAGUSD: Score=${dados.xag_score}, Z-Score=${dados.xag_zscore}, Sinal_MT5=${dados.xag_sinal}, OrderFlow=${dados.xag_absorcao}

Regras de decisão (seja ágil e evite excesso de bloqueios no BTCUSD):
1. Se BTCUSD tiver Sinal_MT5="COMPRA", OU OrderFlow="ABSORBED_BUY", OU Z-Score <= -1.55 (e >= -3.5), libere "LIBERADO_COMPRA" com ia_ativo_alvo="BTCUSD" (mesmo que OrderFlow seja "NEUTRO").
2. Se BTCUSD tiver Sinal_MT5="VENDA", OU OrderFlow="ABSORBED_SELL", OU Z-Score >= 1.55 (e <= 3.5), libere "LIBERADO_VENDA" com ia_ativo_alvo="BTCUSD" (mesmo que OrderFlow seja "NEUTRO").
3. Caso contrário, retorne "BLOQUEADO" e ia_ativo_alvo="NENHUM".

Formato JSON obrigatório:
{"ia_permissao":"LIBERADO_COMPRA|LIBERADO_VENDA|BLOQUEADO","ia_ativo_alvo":"BTCUSD|NENHUM","ia_estrategia":"SCALP_ZSCORE","ia_confianca":0-100,"ia_justificativa":"frase curta em português"}`;

      const geminiRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.1 }
          })
        }
      );

      if (geminiRes.ok) {
        const geminiData = await geminiRes.json();
        const rawText = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || "";
        const cleanJson = rawText.replace(/```json|```/g, "").trim();
        try {
          const parsed = JSON.parse(cleanJson);
          if (parsed.ia_permissao) {
            decisao = {
              ia_permissao: parsed.ia_permissao,
              ia_ativo_alvo: parsed.ia_ativo_alvo || "NENHUM",
              ia_estrategia: parsed.ia_estrategia || "SCALP_ZSCORE",
              ia_confianca: Number(parsed.ia_confianca || 75),
              ia_justificativa: parsed.ia_justificativa || decisao.ia_justificativa
            };
          }
        } catch (e) {
          // Mantém o fallback quantitativo já calculado acima
        }
      }
    }

    // 3. Grava o veredito atualizado no Supabase
    await fetch(`${SUPABASE_URL}/rest/v1/radar_xaus?id=eq.1`, {
      method: "PATCH",
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal"
      },
      body: JSON.stringify({
        ...decisao,
        updated_at: new Date().toISOString()
      })
    });

    return res.status(200).json({ ok: true, decisao });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
