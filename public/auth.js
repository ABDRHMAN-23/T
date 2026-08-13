const AUTH_KEY='mas3ed-auth-v3';
const LEGACY_AUTH_KEY='mas3ed-auth-v2';

export function getSession(){
  try{
    const current=localStorage.getItem(AUTH_KEY);
    if(current) return JSON.parse(current);
    const legacy=localStorage.getItem(LEGACY_AUTH_KEY);
    if(legacy){
      const session=JSON.parse(legacy);
      localStorage.setItem(AUTH_KEY,JSON.stringify(session));
      localStorage.removeItem(LEGACY_AUTH_KEY);
      return session;
    }
    return null;
  }catch{return null}
}

export function setSession(session){
  if(session) localStorage.setItem(AUTH_KEY,JSON.stringify(session));
  else localStorage.removeItem(AUTH_KEY);
}

export async function authRequest(path, body){
  const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const x=await r.json().catch(()=>({}));
  if(!r.ok) throw new Error(x.error||'تعذر تنفيذ الطلب');
  return x;
}

let refreshing=null;
export async function refreshSession(){
  const current=getSession();
  if(!current?.refresh_token) return null;
  if(refreshing) return refreshing;
  refreshing=(async()=>{
    try{
      const r=await fetch('/api/auth/refresh',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({refresh_token:current.refresh_token})});
      const x=await r.json().catch(()=>({}));
      if(!r.ok || !x.session) return null;
      setSession(x.session);
      return x.session;
    }catch{return null}
    finally{refreshing=null;}
  })();
  return refreshing;
}

export async function api(path, options={}, retry=true){
  const s=getSession();
  const headers={'Content-Type':'application/json',...(options.headers||{})};
  if(s?.access_token) headers.Authorization=`Bearer ${s.access_token}`;
  let r=await fetch(path,{...options,headers});
  if(r.status===401 && retry){
    const fresh=await refreshSession();
    if(fresh?.access_token) return api(path,options,false);
    setSession(null);
    throw new Error('انتهت الجلسة');
  }
  const x=await r.json().catch(()=>({}));
  if(!r.ok) throw new Error(x.error||'تعذر تنفيذ الطلب');
  return x;
}
