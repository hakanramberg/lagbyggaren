import Store from '../store.js';
import { ApiError, verifyIdentity } from './auth.mjs';
const MAX_BYTES = 750000;
const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), b => b.toString(16).padStart(2, '0')).join('');
const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers });
const validEmail = value => typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
async function load(env, email, linkHash) {
  let row = await env.DB.prepare('SELECT version, payload FROM workspace WHERE id = 1').first();
  if (!row) {
    const ownerEmail = (env.OWNER_EMAIL || '').trim().toLowerCase();
    if (!validEmail(ownerEmail)) throw new ApiError(503, 'Huvudtränaren är inte konfigurerad.');
    if (linkHash ? linkHash !== env.OWNER_TOKEN_HASH : email !== ownerEmail) throw new ApiError(403, 'Huvudtränaren behöver öppna appen först.');
    const id = crypto.randomUUID(), state = Store.initial(id, env.OWNER_NAME || 'Huvudtränare');
    state.coaches[0].email = ownerEmail;
    const data = { state, ownerId: id, ...(linkHash ? { tokens: { [linkHash]: id } } : {}) };
    await env.DB.prepare('INSERT OR IGNORE INTO workspace (id, version, payload) VALUES (1, 0, ?)').bind(JSON.stringify(data)).run();
    row = await env.DB.prepare('SELECT version, payload FROM workspace WHERE id = 1').first();
  }
  return JSON.parse(row.payload);
}
function envelope(data, actor) { return { state: data.state, me: actor, owner: actor === data.ownerId }; }
async function readBody(request) {
  if (!request.headers.get('content-type')?.startsWith('application/json')) throw new ApiError(415, 'JSON krävs.');
  if (Number(request.headers.get('content-length')) > MAX_BYTES) throw new ApiError(413, 'Filen är för stor.');
  if (!request.body) throw new ApiError(400, 'Uppgifter saknas.');
  const reader = request.body.getReader(), chunks = []; let total = 0;
  while (true) {
    const { done, value } = await reader.read(); if (done) break;
    total += value.byteLength; if (total > MAX_BYTES) { await reader.cancel(); throw new ApiError(413, 'Filen är för stor.'); } chunks.push(value);
  }
  const bytes = new Uint8Array(total); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  try { return JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new ApiError(400, 'Filen innehåller inte giltiga uppgifter.'); }
}
async function portalMode(env){
  if(env.LAG_PORTAL_MODE!=='true')return false;
  if(!env.PORTAL_LAG)throw new ApiError(503,'Kopplingen till Tränarportalen saknas.');
  const enabled=await env.PORTAL_LAG.enabled();
  if(typeof enabled!=='boolean')throw new ApiError(503,'Tränarportalens läge kunde inte verifieras.');
  return enabled;
}
const teamSchema='CREATE TABLE IF NOT EXISTS portal_workspace (team TEXT PRIMARY KEY, version INTEGER NOT NULL, payload TEXT NOT NULL CHECK (json_valid(payload)))';
function portalProjection(data,session){
  const legacy=data.legacyOwnerId,me=session.members.find(x=>x.me);
  if(!me||session.members.filter(x=>x.me).length!==1)throw new ApiError(403,'Ingen åtkomst till laget.');
  const id=m=>m.owner&&legacy?legacy:m.id;
  const coaches=session.members.map(x=>({id:id(x),name:x.name}));
  if(new Set(coaches.map(x=>x.id)).size!==coaches.length)throw Error('Ogiltiga ledaridentiteter.');
  const players=Store.validatePlayers(session.players);
  const norm=x=>x.trim().normalize('NFC').replace(/\s+/gu,' ').toLocaleLowerCase('sv-SE');
  const recent=new Intl.Collator('sv-SE',{sensitivity:'base'});
  const ids=new Set();
  for(const p of players){
    const same=(data.legacyPlayers||[]).filter(old=>norm(old.name)===norm(p.name));
    const exactCount=players.filter(x=>norm(x.name)===norm(p.name)).length;
    // Keep an old ID only for a unique exact full-name match. Never guess on first names.
    const chosen=data.rosterIds?.[p.id]||((exactCount===1&&same.length===1&&p.name.includes(' '))?same[0].id:p.id);
    if(ids.has(chosen))throw Error('Spelaridentiteterna behöver stämmas av.');
    data.rosterIds[p.id]=chosen;ids.add(chosen);p.id=chosen;
  }
  players.sort((a,b)=>recent.compare(a.name.split(/\s+/)[0],b.name.split(/\s+/)[0])||recent.compare(a.name,b.name));
  return {state:{version:data.version,proposals:data.proposals,players,coaches},me:id(me),owner:me.owner===true,team:session.team,rosterRevision:session.revision};
}
async function loadPortalWorkspace(env,team){
  await env.DB.prepare(teamSchema).run();
  const read=()=>env.DB.prepare('SELECT version,payload FROM portal_workspace WHERE team=?').bind(team).first();
  let row=await read();
  if(!row){
    const old=team==='p13'?await env.DB.prepare('SELECT version,payload FROM workspace WHERE id = 1').first():null;
    const source=old?JSON.parse(old.payload):null;
    // A snapshot migration keeps the legacy workspace intact and inaccessible to the new team storage.
    const data={proposals:source?.state?.proposals??[],legacyOwnerId:source?.ownerId??null,legacyPlayers:(source?.state?.players??[]).map(({id,name})=>({id,name})),rosterIds:{}};
    await env.DB.prepare('INSERT OR IGNORE INTO portal_workspace(team,version,payload) VALUES(?,0,?)').bind(team,JSON.stringify(data)).run();
    row=await read();
  }
  const parsed=JSON.parse(row.payload);
  return {...parsed,version:row.version,rosterIds:parsed.rosterIds??{}};
}
async function portalApi(request,env,url){
  if(!env.DB||!env.PORTAL_LAG)throw new ApiError(503,'Kopplingen till Tränarportalen är inte tillgänglig.');
  const token=request.headers.get('authorization')?.match(/^Portal ([a-f0-9]{64})$/)?.[1];
  if(!token)throw new ApiError(401,'Öppna Lagbyggaren i Tränarportalen.');
  if(request.method!=='GET'&&(request.headers.get('origin')!==url.origin||request.headers.get('sec-fetch-site')==='cross-site'))throw new ApiError(403,'Begäran tillåts inte från en annan webbplats.');
  const session=await env.PORTAL_LAG.session(token);
  if(!session||!/^([pf])\d{2}$/.test(session.team)||!Number.isSafeInteger(session.revision)||!Array.isArray(session.members))throw new ApiError(403,'Öppna Lagbyggaren på nytt i Tränarportalen.');
  const data=await loadPortalWorkspace(env,session.team);
  const current=portalProjection(data,session);
  if(request.method==='GET'&&url.pathname==='/api/state')return json(current);
  if(request.method!=='POST'||url.pathname!=='/api/action')throw new ApiError(403,'Spelare och ledarbehörigheter hanteras i Tränarportalen.');
  const body=await readBody(request);
  if(body.version!==current.state.version||body.rosterRevision!==session.revision)return json({error:'Truppen eller lagförslagen har ändrats. Försök igen.',...current},409);
  if(!/^proposal\.(save|staff|vote|accept)$/.test(body.action?.type||''))throw new ApiError(403,'Spelaruppgifter hanteras i Tränarportalen.');
  let next;
  try{next=Store.apply(current.state,body.action,current.me,crypto.randomUUID());}
  catch(e){throw new ApiError(400,e.message);}
  const encoded=JSON.stringify({...data,version:undefined,proposals:next.proposals});
  if(new TextEncoder().encode(encoded).byteLength>MAX_BYTES)throw new ApiError(413,'Gruppens lagring har nått storleksgränsen.');
  const saved=await env.DB.prepare('UPDATE portal_workspace SET version=?,payload=? WHERE team=? AND version=?').bind(next.version,encoded,session.team,data.version).run();
  if(saved.meta.changes!==1)return json({error:'En kollega hann spara. Öppna senaste förslaget och försök igen.'},409);
  return json({...current,state:next});
}
export function createHandler(verify = verifyIdentity) {
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      const links = env.AUTH_MODE === 'links';
      let usePortal=false;
      if(url.pathname==='/config.js'||url.pathname.startsWith('/api/'))try{usePortal=await portalMode(env);}catch{if(url.pathname==='/config.js')return new Response('window.LAGBYGGAREN_CONFIG={shared:true,auth:"portal"};',{headers:{...headers,'Content-Type':'text/javascript; charset=utf-8'}});return json({error:'Kopplingen till Tränarportalen är inte tillgänglig.'},503);}
      if (url.pathname === '/config.js' && request.method === 'GET') return new Response('window.LAGBYGGAREN_CONFIG = ' + JSON.stringify({ shared: true, auth: usePortal ? 'portal' : links ? 'links' : 'access', pollMs: 30000, migration: true }) + ';', { headers: { ...headers, 'Content-Type': 'text/javascript; charset=utf-8' } });
      if (url.pathname === '/health') return json({ ok: true });
      if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
      try {
        if(usePortal)return await portalApi(request,env,url);
        if (!env.DB) throw new ApiError(503, 'Gemensam lagring är inte konfigurerad.');
        let email, linkHash;
        if (links) {
          const token = request.headers.get('authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
          if (!token) throw new ApiError(401, 'Öppna din personliga tränarlänk.');
          if (!/^[a-f0-9]{64}$/.test(env.OWNER_TOKEN_HASH || '')) throw new ApiError(503, 'Tränarlänkar är inte konfigurerade.');
          linkHash = await digest(token);
        } else email = await verify(request, env);
        if (request.method !== 'GET') {
          if (request.headers.get('origin') !== url.origin) throw new ApiError(403, 'Öppna appen på dess egen webbadress.');
          if (request.headers.get('sec-fetch-site') === 'cross-site') throw new ApiError(403, 'Begäran tillåts inte från en annan webbplats.');
        }
        const data = await load(env, email, linkHash);
        const actor = links ? data.tokens?.[linkHash] : data.state.coaches.find(c => c.email === email)?.id;
        if (!actor) throw new ApiError(403, links ? 'Tränarlänken är ogiltig eller har återkallats. Be huvudtränaren om en ny länk.' : 'Din e-postadress har inte bjudits in av huvudtränaren.');
        if (request.method === 'GET' && url.pathname === '/api/state') return json(envelope(data, actor));
        if (request.method !== 'POST') throw new ApiError(405, 'Metoden stöds inte.');
        const body = await readBody(request);
        if (body.version !== data.state.version) return json({ error: 'En kollega hann spara en ändring. Senaste uppgifterna har hämtats; försök igen.', ...envelope(data, actor) }, 409);
        const oldVersion = data.state.version;
        let result = {};
        if (url.pathname === '/api/action') {
          try { data.state = Store.apply(data.state, body.action, actor, crypto.randomUUID()); }
          catch (error) { throw new ApiError(400, error.message); }
        } else if (url.pathname === '/api/migrate') {
          if (actor !== data.ownerId) throw new ApiError(403, 'Endast huvudtränaren får flytta in historik.');
          if (data.state.players.length || data.state.proposals.length) throw new ApiError(400, 'Historik kan bara flyttas in i en tom grupp. Befintliga uppgifter skrivs inte över.');
          const source = body.snapshot;
          if (!source || source.schema !== 2 || !Array.isArray(source.proposals) || source.proposals.length > 200) throw new ApiError(400, 'Välj en säkerhetskopia från Lagbyggaren.');
          try {
            data.state.players = Store.validatePlayers(source.players);
            data.state.proposals = source.proposals.map(p => {
              const clean = Store.proposalData(p);
              if (!['review', 'accepted'].includes(p.status)) throw Error('Ogiltig status i historiken.');
              const now = new Date().toISOString();
              const record = { ...clean, id: crypto.randomUUID(), revision: 1, status: p.status, votes: {}, previous: [], createdBy: actor, createdAt: now, updatedAt: now, importedAt: now };
              if (p.status === 'accepted') {
                if (!Number.isFinite(Date.parse(p.acceptedAt))) throw Error('Ogiltigt datum i historiken.');
                record.acceptedAt = new Date(p.acceptedAt).toISOString(); record.acceptedBy = actor; record.reviewers = [];
              }
              return record;
            });
          } catch (error) { throw new ApiError(400, error.message); }
          data.state.version++;
        } else if (url.pathname === '/api/invite') {
          if (actor !== data.ownerId) throw new ApiError(403, 'Huvudtränaren bjuder in kollegor.');
          if (links) {
            if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 70) throw new ApiError(400, 'Ange kollegans namn.');
            if (data.state.coaches.length >= 20) throw new ApiError(400, 'Max 20 tränare i denna grupp.');
            const invitation = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
            const id = crypto.randomUUID();
            data.tokens[await digest(invitation)] = id;
            data.state.coaches.push({ id, name: body.name.trim() });
            data.state.version++; result = { invitation };
          } else {
          if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 70 || !validEmail(body.email)) throw new ApiError(400, 'Ange kollegans namn och e-postadress.');
          const invitedEmail = body.email.trim().toLowerCase();
          if (data.state.coaches.some(c => c.email === invitedEmail)) throw new ApiError(400, 'Den e-postadressen är redan inbjuden.');
          if (data.state.coaches.length >= 20) throw new ApiError(400, 'Max 20 tränare i denna grupp.');
          data.state.coaches.push({ id: crypto.randomUUID(), name: body.name.trim(), email: invitedEmail });
          data.state.version++; result = { inviteUrl: url.origin + '/', invitedEmail };
          }
        } else if (url.pathname === '/api/revoke') {
          if (actor !== data.ownerId || body.id === actor) throw new ApiError(403, 'Åtkomsten kan inte tas bort.');
          data.state.coaches = data.state.coaches.filter(c => c.id !== body.id); data.state.version++;
          if (links) for (const key of Object.keys(data.tokens)) if (data.tokens[key] === body.id) delete data.tokens[key];
        } else throw new ApiError(404, 'Åtgärden finns inte.');
        const encoded = JSON.stringify(data);
        if (new TextEncoder().encode(encoded).byteLength > MAX_BYTES) throw new ApiError(413, 'Gruppens lagring har nått appens storleksgräns. Exportera en säkerhetskopia och kontakta huvudtränaren.');
        // Atomic compare-and-swap prevents two Workers from overwriting each other's votes.
        const saved = await env.DB.prepare('UPDATE workspace SET version = ?, payload = ? WHERE id = 1 AND version = ?').bind(data.state.version, encoded, oldVersion).run();
        if (saved.meta.changes !== 1) {
          const current = await load(env, email, linkHash);
          if (links ? current.tokens?.[linkHash] !== actor : !current.state.coaches.some(c => c.id === actor && c.email === email)) throw new ApiError(403, 'Din åtkomst har tagits bort.');
          return json({ error: 'En kollega hann spara. Senaste uppgifterna har hämtats; försök igen.', ...envelope(current, actor) }, 409);
        }
        return json({ ...envelope(data, actor), ...result });
      } catch (error) {
        return json({ error: error instanceof ApiError ? error.message : 'Gemensam lagring är tillfälligt otillgänglig. Ändringen är inte bekräftad. Försök igen senare.' }, error instanceof ApiError ? error.status : 503);
      }
    }
  };
}
export default createHandler();
