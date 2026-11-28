// Rota 8 Cervejaria — intermediário de cálculo de frete (Cloudflare Worker)
//
// Configuração no Cloudflare (Settings > Variables and Secrets):
//   MELHOR_ENVIO_TOKEN  (Secret)  token de acesso do Melhor Envio
//   CEP_ORIGEM          (Text)    88210000
//   CONTATO_EMAIL       (Text)    e-mail de contato da Rota 8 (o Melhor Envio exige)
//
// Pacote padrão da assinatura: 14 x 14 x 17 cm, 2,2 kg.

const PACOTE = { width: 14, length: 14, height: 17, weight: 2.2 };
const ORIGEM_PADRAO = '88210000';
const ME_URL = 'https://melhorenvio.com.br/api/v2/me/shipment/calculate';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (request.method !== 'GET') return json({ erro: 'Método não permitido' }, 405);

    const cep = (new URL(request.url).searchParams.get('cep') || '').replace(/\D/g, '');
    if (cep.length !== 8) return json({ erro: 'CEP inválido' }, 400);
    if (!env.MELHOR_ENVIO_TOKEN) return json({ erro: 'Token não configurado' }, 500);

    const corpo = {
      from: { postal_code: env.CEP_ORIGEM || ORIGEM_PADRAO },
      to: { postal_code: cep },
      products: [{
        id: 'assinatura',
        width: PACOTE.width,
        height: PACOTE.height,
        length: PACOTE.length,
        weight: PACOTE.weight,
        insurance_value: 0,
        quantity: 1,
      }],
      options: { receipt: false, own_hand: false },
    };

    let resp;
    try {
      resp = await fetch(ME_URL, {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + env.MELHOR_ENVIO_TOKEN,
          'User-Agent': 'Rota 8 Cervejaria (' + (env.CONTATO_EMAIL || 'contato@rota8cervejaria.com.br') + ')',
        },
        body: JSON.stringify(corpo),
      });
    } catch (e) {
      return json({ erro: 'Falha ao consultar o Melhor Envio' }, 502);
    }

    const dados = await resp.json().catch(() => null);
    if (!resp.ok || !Array.isArray(dados)) {
      return json({ erro: 'Resposta inválida do Melhor Envio', status: resp.status }, 502);
    }

    const opcoes = dados
      .filter(s => !s.error)
      .map(s => ({
        servico: s.name,
        transportadora: s.company && s.company.name,
        valor: Number(s.custom_price ?? s.price),
        prazo: Number(s.custom_delivery_time ?? s.delivery_time),
      }))
      .filter(o => Number.isFinite(o.valor) && Number.isFinite(o.prazo));

    return json({ destino: cep, opcoes });
  },
};
