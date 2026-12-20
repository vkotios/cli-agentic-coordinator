import path from 'node:path';

export function buildCompletionRequest(file,lease,result) {
  const request={file:path.resolve(file),id:lease.id,createdAt:lease.createdAt,keeperPid:result.keeper_pid,
    keeperCreatedAt:result.keeper_created_at??null,monitored:!!result.monitor_pid};
  const encoded=JSON.stringify(request);
  parseCompletionRequest(encoded);
  return encoded;
}

export function parseCompletionRequest(arg) {
  const request=JSON.parse(arg);
  const {file,id,createdAt,keeperPid,keeperCreatedAt,monitored}=request;
  if(typeof file!=='string'||!path.isAbsolute(file)||typeof id!=='string'||!id||
     typeof createdAt!=='string'||!Number.isFinite(Date.parse(createdAt))||
     !Number.isSafeInteger(keeperPid)||keeperPid<=0||typeof monitored!=='boolean'||
     !(keeperCreatedAt===null||typeof keeperCreatedAt==='string'||Number.isFinite(keeperCreatedAt)))throw Error('Invalid completion request');
  return request;
}
