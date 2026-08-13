import http from 'node:http';

function check(path){
  return new Promise(resolve=>{
    const req=http.get(`http://localhost:3000${path}`,res=>{
      let body=''; res.on('data',c=>body+=c); res.on('end',()=>resolve({status:res.statusCode,body}));
    });
    req.on('error',err=>resolve({status:0,body:err.message}));
    req.setTimeout(3000,()=>{req.destroy();resolve({status:0,body:'timeout'});});
  });
}
const live=await check('/health/live');
console.log('live',live.status,live.body);
process.exit(live.status===200?0:1);
