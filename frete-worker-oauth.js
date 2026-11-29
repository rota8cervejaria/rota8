// Rota 8 Cervejaria — intermediário de cálculo de frete (Cloudflare Worker, com autorização OAuth)
//
// Configuração no Cloudflare (Worker rota8-frete > Settings):
//   Bindings > KV Namespace:  variável TOKENS  (namespace criado em Storage & Databases > KV)
//   Variables:
//     CLIENT_ID      (Text)    9002031
//     CLIENT_SECRET  (Secret)  secret do aplicativo no Melhor Envio
//     REDIRECT_URI   (Text)    https://rota8-frete.joacir-rodriguess.workers.dev/callback
//     CEP_ORIGEM     (Text)    88210000
//     CONTATO_EMAIL  (Text)    e-mail de contato da Rota 8
//
// Autorização (uma vez): abrir /autorizar no navegador e aprovar no Melhor Envio.

const PACOTE = { width: 14, length: 14, height: 17, weight: 2.2 };
const ORIGEM_PADRAO = '88210000';
const ME_BASE = 'https://melhorenvio.com.br';
const ME_CALCULO = ME_BASE + '/api/v2/me/shipment/calculate';
const SCOPE = 'shipping-calculate';
const CHAVE_TOKENS = 'tokens';
const CHAVE_STATE = 'state';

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

function pagina(titulo, mensagem, status = 200) {
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${titulo}</title></head><body style="font-family:sans-serif;padding:16px"><h2>${titulo}</h2><p>${mensagem}</p></body></html>`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

// Pede um token ao Melhor Envio (troca de código ou renovação).
async function trocarNoToken(env, extra) {
  const resp = await fetch(ME_BASE + '/oauth/token', {
    method: 'POST',
    headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.CLIENT_ID, client_secret: env.CLIENT_SECRET, ...extra }),
  });
  const dados = await resp.json().catch(() => null);
  if (!resp.ok || !dados || !dados.access_token) return null;
  return {
    access_token: dados.access_token,
    refresh_token: dados.refresh_token,
    expires_at: Date.now() + (Number(dados.expires_in) || 3600) * 1000,
  };
}

// Devolve um access_token válido, renovando quando estiver perto de vencer.
async function obterAccessToken(env, forcar = false) {
  const atual = await env.TOKENS.get(CHAVE_TOKENS, 'json');
  if (!atual) return null;
  if (!forcar && atual.expires_at && Date.now() < atual.expires_at - 60000) return atual.access_token;

  const novo = await trocarNoToken(env, { grant_type: 'refresh_token', refresh_token: atual.refresh_token });
  if (!novo) return null;
  if (!novo.refresh_token) novo.refresh_token = atual.refresh_token;
  await env.TOKENS.put(CHAVE_TOKENS, JSON.stringify(novo));
  return novo.access_token;
}

async function autorizar(env) {
  if (!env.CLIENT_ID || !env.REDIRECT_URI) {
    return pagina('Configuração incompleta', 'Faltam CLIENT_ID ou REDIRECT_URI nas variáveis do Worker.', 500);
  }
  const state = crypto.randomUUID();
  await env.TOKENS.put(CHAVE_STATE, state, { expirationTtl: 600 });
  const params = new URLSearchParams({
    client_id: env.CLIENT_ID,
    redirect_uri: env.REDIRECT_URI,
    response_type: 'code',
    scope: SCOPE,
    state,
  });
  return Response.redirect(ME_BASE + '/oauth/authorize?' + params.toString(), 302);
}

async function callback(url, env) {
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const esperado = await env.TOKENS.get(CHAVE_STATE);
  if (!code || !state || state !== esperado) {
    return pagina('Autorização não confirmada', 'Abra /autorizar de novo e tente outra vez.', 400);
  }
  await env.TOKENS.delete(CHAVE_STATE);

  const tokens = await trocarNoToken(env, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: env.REDIRECT_URI,
  });
  if (!tokens) {
    return pagina('Falha na autorização', 'O Melhor Envio não aceitou o código. Confira CLIENT_ID, CLIENT_SECRET e REDIRECT_URI.', 502);
  }
  await env.TOKENS.put(CHAVE_TOKENS, JSON.stringify(tokens));
  return pagina('Autorizado', 'Rota 8 conectada ao Melhor Envio. Pode fechar esta página.');
}

function consultarMelhorEnvio(env, token, cep) {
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
  return fetch(ME_CALCULO, {
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + token,
      'User-Agent': 'Rota 8 Cervejaria (' + (env.CONTATO_EMAIL || 'contato@rota8cervejaria.com.br') + ')',
    },
    body: JSON.stringify(corpo),
  });
}

async function calcular(url, env) {
  const cep = (url.searchParams.get('cep') || '').replace(/\D/g, '');
  if (cep.length !== 8) return json({ erro: 'CEP inválido' }, 400);

  try {
    let token = await obterAccessToken(env);
    if (!token) return json({ erro: 'Autorização pendente. Abra /autorizar no navegador.' }, 500);

    let resp = await consultarMelhorEnvio(env, token, cep);
    if (resp.status === 401) {
      token = await obterAccessToken(env, true);
      if (!token) return json({ erro: 'Autorização expirou. Abra /autorizar de novo.' }, 500);
      resp = await consultarMelhorEnvio(env, token, cep);
    }

    const dados = await resp.json().catch(() => null);
    if (!resp.ok || !Array.isArray(dados)) {
      return json({ erro: 'Resposta inválida do Melhor Envio', status: resp.status }, 502);
    }

    // Diagnóstico: /?cep=XXXXXXXX&debug=1 mostra a resposta bruta do Melhor Envio
    if (url.searchParams.get('debug') === '1') {
      return json({ destino: cep, origem: env.CEP_ORIGEM || ORIGEM_PADRAO, bruto: dados });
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
  } catch (e) {
    return json({ erro: 'Falha ao consultar o Melhor Envio' }, 502);
  }
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (request.method !== 'GET') return json({ erro: 'Método não permitido' }, 405);
    if (!env.TOKENS) return json({ erro: 'KV TOKENS não configurado' }, 500);

    const url = new URL(request.url);
    if (url.pathname === '/autorizar') return autorizar(env);
    if (url.pathname === '/callback') return callback(url, env);
    return calcular(url, env);
  },
};
