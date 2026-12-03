import {processAttendanceNotice,queueAttendanceNotice} from './lesson-notifications.mjs';
import {latestLessonBackup} from './lesson-backup.mjs';
import {isTeacherPassword} from '../../teacher-auth.mjs';
import {attendanceDates,lessonDate} from '../../lesson-data.mjs';
import {payBands,readPayRate} from '../../lesson-payroll.mjs';

const groups=['classes','students','attendance'];
const encoder=new TextEncoder();
const hex=bytes=>Array.from(new Uint8Array(bytes),byte=>byte.toString(16).padStart(2,'0')).join('');
const hash=async value=>hex(await crypto.subtle.digest('SHA-256',encoder.encode(value)));
const id=value=>typeof value==='string'&&/^[a-f0-9-]{36}$/.test(value);
const text=(value,max)=>typeof value==='string'&&value.length<=max;
const filled=(value,max)=>text(value,max)&&Boolean(value.trim());
const lessonDuration=value=>value===60||value===90;
const integer=(value,max)=>Number.isInteger(value)&&value>0&&value<=max;
const reply=(error,status=400)=>Response.json({error},{status});
const same=(a,b)=>a.length===b.length&&Array.from(a).reduce((diff,c,i)=>diff|(c.charCodeAt(0)^b.charCodeAt(i)),0)===0;

async function passwordHash(password,salt){
 const key=await crypto.subtle.importKey('raw',encoder.encode(password),'PBKDF2',false,['deriveBits']);
 return hex(await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt:encoder.encode(salt),iterations:100000},key,256));
}

function logLoginFailure(action,status){
 if(action!=='teacher-login'&&action!=='admin-login')return;
 const reason={
  401:'invalid_credentials',
  403:'missing_client_ip',
  429:'rate_limited',
  503:'service_unavailable'
 }[status];
 console.warn({event:'lesson_login_failed',action,status,reason:reason??'unexpected_response'});
}

export async function handleLessonRegister(request,env,json,readBytes){
 if(!env.LESSON_REGISTER)return json({error:'课时共享服务尚未启用。'},503);
 if(!request.headers.get('Content-Type')?.startsWith('application/json'))return json({error:'需要 JSON 请求。'},415);
 let body;
 try{body=JSON.parse(new TextDecoder().decode(await readBytes(request,1500000)));}
 catch{return json({error:'请求格式无效或内容过大。'},400);}
 if(!body||typeof body!=='object'||Array.isArray(body))return json({error:'请求格式无效。'},400);
 try{
  const store=env.LESSON_REGISTER.get(env.LESSON_REGISTER.idFromName('training-center'));
  const ip=request.headers.get('CF-Connecting-IP');
  if(!ip){
   logLoginFailure(body.action,403);
   return json({error:'无法确认登录来源。'},403);
  }
  const response=await store.fetch('https://lesson-register/api',{
   method:'POST',body:JSON.stringify({body,client:await hash(ip)})
  });
  const result=await response.json();
  if(!response.ok)logLoginFailure(body.action,response.status);
  return json(result,response.status);
 }catch{
  logLoginFailure(body.action,503);
  return json({error:'课时共享服务暂时不可用，请稍后重试。'},503);
 }
}

async function rows(storage,group){
 return [...(await storage.list({prefix:group+':'})).values()];
}

async function snapshot(storage){
 const data=Object.fromEntries(await Promise.all(groups.map(async group=>[group,await rows(storage,group)])));
 data.classes=data.classes.map(courseRecord).sort((a,b)=>a.code.localeCompare(b.code,'zh',{numeric:true}));
 data.students=data.students.map(item=>studentRecord(item)).sort(compareStudents);
 data.attendance.sort((a,b)=>b.date.localeCompare(a.date)||b.lesson-a.lesson);
 return {data,revision:await storage.get('revision')??0};
}

function validRecord(group,item){
 if(!id(item?.id))return false;
 if(group==='classes')return ['code','name','days','time','room'].every(key=>text(item[key],120))&&text(item.teacher,10000)&&
  ['start','end'].every(key=>item[key]===''||lessonDate(item[key]))&&(!item.start||!item.end||item.start<=item.end)&&
  (item.hours===null||integer(item.hours,10000))&&text(item.notes,1000);
 if(group==='students')return text(item.name,120)&&text(item.phone,120)&&
  (item.classId===''||id(item.classId))&&(item.enrolled===''||lessonDate(item.enrolled))&&
  Number.isSafeInteger(item.attendedAdjustment);
 return id(item.classId)&&id(item.studentId)&&lessonDate(item.date)&&integer(item.lesson,10000)&&
  ['出勤','补课','缺勤','请假'].includes(item.status)&&text(item.teacher,120)&&text(item.topic,120)&&text(item.content,1000)&&(item.durationMinutes==null||lessonDuration(item.durationMinutes));
}

const columns={
 classes:['id','code','name','teacher','days','time','start','end','hours','room','notes'],
 students:['id','name','phone','classId','enrolled','attendedAdjustment'],
 attendance:['id','date','studentId','classId','lesson','teacher','topic','content','status','durationMinutes','teacherUsername']
};
const select=(item,keys)=>Object.fromEntries(keys.map(key=>[key,item[key]]));
function courseRecord(item){
 const course=select(item??{},columns.classes);
 for(const key of columns.classes.slice(1))course[key]??=key==='hours'?null:'';
 return course;
}
function studentRecord(item,previous){
 return {id:item?.id,name:item?.name??'',phone:item?.phone??'',classId:item?.classId??'',enrolled:item?.enrolled??'',
  attendedAdjustment:item?.attendedAdjustment??(previous?.classId===(item?.classId??'')?previous.attendedAdjustment:0)
 };
}
function compareStudents(a,b){
 return (a.name??'').localeCompare(b.name??'','zh',{numeric:true})||a.id.localeCompare(b.id);
}
const attendanceKey=item=>[item.studentId,item.classId,item.date,item.lesson].join(':');

function validData(data){
 const courses=new Set(data.classes.map(item=>item.id));
 const students=new Set(data.students.map(item=>item.id));
 for(const group of groups){
  const ids=new Set();
  const keys=new Set();
  for(const item of data[group]){
   if(!validRecord(group,item))return false;
   if(ids.has(item.id))return false;
   ids.add(item.id);
   if(group==='attendance'||(group==='classes'&&item.code)){
    const key=group==='attendance'?attendanceKey(item):item.code.toLowerCase();
    if(keys.has(key))return false;
    keys.add(key);
   }
  }
 }
 return data.students.every(item=>!item.classId||courses.has(item.classId))&&
  data.attendance.every(item=>courses.has(item.classId)&&students.has(item.studentId));
}

function classLesson(records,date){
 let latest=0,scheduled=0;
 for(const record of records){
  latest=Math.max(latest,record.lesson);
  if(record.date===date)scheduled=Math.max(scheduled,record.lesson);
 }
 return scheduled||latest+1;
}

export class LessonRegister {
 constructor(state,env){this.storage=state.storage;this.env=env;}

 async alarm(){await processAttendanceNotice(this.storage,this.env);}

 async rateLimit(client){
  // A rolling window per IP covers both teacher and administrator login attempts.
  return this.storage.transaction(async storage=>{
   const key='attempt:'+client;
   const now=Date.now();
   const old=await storage.get(key);
   const attempt=old?.until>now?old:{count:0,until:now+300000};
   if(attempt.count>=12)return false;
   await storage.put(key,{...attempt,count:attempt.count+1});
   return true;
  });
 }

 async fetch(request){
  if(new URL(request.url).pathname==='/internal/backup'&&request.method==='POST'){
   const scheduledTime=Number(await request.text());
   if(!Number.isFinite(scheduledTime))return new Response(null,{status:400});
   const backup=await this.storage.transaction(async storage=>({
    version:1,scheduledTime,createdAt:new Date().toISOString(),
    ...await snapshot(storage),accounts:await rows(storage,'account')
   }));
   return latestLessonBackup(this.env).fetch('https://lesson-backup/latest',{method:'PUT',body:JSON.stringify(backup)});
  }
  const {body,client}=await request.json();
  const {action}=body;
  if(action==='admin-login'||action==='teacher-login'){
   if(!await this.rateLimit(client))return reply('尝试次数过多，请五分钟后重试。',429);
   if(!filled(body.password,action==='admin-login'?128:Infinity))return reply('用户名或密码不正确。',401);
   if(action==='admin-login'){
    if(!await isTeacherPassword(body.password))return reply('教师工具密码不正确。',401);
    return this.session('admin');
   }
   const username=String(body.username??'').trim().toLowerCase();
   const account=/^[a-z0-9._-]{3,40}$/.test(username)?await this.storage.get('account:'+username):null;
   const digest=await passwordHash(body.password,account?.salt??'unregistered-account');
   if(!account||account.disabled||!same(digest,account.digest))return reply('用户名或密码不正确。',401);
   return this.session(username,account.salt);
  }
  if(typeof body.token!=='string'||!/^[a-f0-9]{64}$/.test(body.token))return reply('请先登录。',401);
  const sessionKey='session:'+await hash(body.token);
  const auth=await this.storage.get(sessionKey);
  if(!auth||auth.expires<=Date.now()){
   if(auth)await this.storage.delete(sessionKey);
   return reply('登录已过期，请重新登录。',401);
  }
  if(action==='logout'){
   await this.storage.delete(sessionKey);
   return Response.json({});
  }
  if(auth.user==='admin')return this.admin(body);
  return this.teacher(body,auth);
 }

 async session(user,salt){
  const token=hex(crypto.getRandomValues(new Uint8Array(32)));
  const lifetime=user==='admin'?8*3600000:30*86400000;
  await this.storage.put('session:'+await hash(token),{user,salt:salt??null,expires:Date.now()+lifetime});
  return Response.json({token});
 }

 async admin(body){
  if(body.action==='admin-backup'){
   if(!this.env?.LESSON_BACKUP)return reply('业务备份服务尚未启用。',503);
   return latestLessonBackup(this.env).fetch('https://lesson-backup/latest');
  }
  if(body.action==='admin-read'){
   const state=await this.storage.transaction(snapshot);
   const accounts=[...(await this.storage.list({prefix:'account:'})).values()].map(item=>select(item,['username','name','classIds','disabled',...payBands.map(band=>band.field)]));
   return Response.json({...state,accounts});
  }
  if(body.action==='admin-account'){
   const username=String(body.username??'').trim().toLowerCase();
   const password=body.password??'';
   const changingPassword=password!=='';
   if(!/^[a-z0-9._-]{3,40}$/.test(username)||username==='admin'||!filled(body.name,80)||
    (!body.replace&&!changingPassword)||(changingPassword&&!filled(password,Infinity))||!Array.isArray(body.classIds)||
    !body.classIds.length||!body.classIds.every(id)){
    return reply('请填写有效用户名、姓名、密码并选择班级。');
   }
   const rates={};
   try{
    for(const {field} of payBands){
     if(Object.hasOwn(body,field))rates[field]=readPayRate(body[field]);
    }
   }catch(error){return reply(error.message);}
   const newSalt=changingPassword?crypto.randomUUID():null;
   const newDigest=newSalt?await passwordHash(password,newSalt):null;
   return this.storage.transaction(async storage=>{
    const classes=await storage.list({prefix:'classes:'});
    const classIds=[...new Set(body.classIds)];
    if(classIds.some(classId=>!classes.has('classes:'+classId)))return reply('所选班级已不存在。');
    const existing=await storage.get('account:'+username);
    if(Boolean(existing)!==Boolean(body.replace))return reply(existing?'该用户名已存在，请编辑原账号。':'账号已不存在，请刷新后重试。',409);
    await storage.put('account:'+username,{username,name:body.name.trim(),classIds,
     salt:newSalt??existing.salt,digest:newDigest??existing.digest,disabled:existing?.disabled??false,
     ...Object.fromEntries(payBands.map(({field})=>[field,Object.hasOwn(rates,field)?rates[field]:existing?.[field]??null]))});
    return Response.json({});
   });
  }
  if(body.action==='admin-disable'){
   if(!/^[a-z0-9._-]{3,40}$/.test(body.username??''))return reply('用户名无效。');
   return this.storage.transaction(async storage=>{
    const key='account:'+body.username;
    const account=await storage.get(key);
    if(!account)return reply('账号已不存在。',404);
    await storage.put(key,{...account,disabled:true});
    return Response.json({});
   });
  }
  if(!['admin-save','admin-migrate'].includes(body.action))return reply('操作无效。',404);
  const migration=body.action==='admin-migrate';
  if(migration?!groups.every(group=>Array.isArray(body.data?.[group])):
   !groups.includes(body.group)||!Array.isArray(body.records)||!body.records.length||body.records.length>500){
   return reply('记录格式无效。');
  }
  return this.storage.transaction(async storage=>{
   const current=await snapshot(storage);
   if(current.revision!==body.revision)return reply('其他设备刚更新了数据，请刷新共享数据后重试。',409);
   const incoming=migration?groups.map(group=>{
    const ids=new Set(current.data[group].map(item=>item.id));
    return [group,body.data[group].filter(item=>!ids.has(item?.id))];
   }):[[body.group,body.records]];
   const changes=incoming.map(([group,records])=>{
    if(group==='students'){
     const previous=new Map(current.data.students.map(item=>[item.id,item]));
     return [group,records.map(item=>studentRecord(item,previous.get(item?.id)))];
    }
    if(group==='classes')return [group,records.map(courseRecord)];
    const oldRecords=new Map(current.data.attendance.map(record=>[record.id,record]));
    return [group,records.map(item=>{
     if(!item)return item;
     const old=oldRecords.get(item.id);
     return {...item,durationMinutes:Object.hasOwn(item,'durationMinutes')?item.durationMinutes:old?.durationMinutes??null,
      teacherUsername:old?.teacher===item.teacher?old?.teacherUsername:undefined};
    })];
   });
   if(changes.every(([,records])=>!records.length))return Response.json({revision:current.revision});
   const newClassIds=[];
   for(const [group,records] of changes){
    if(records.some(item=>!validRecord(group,item))||new Set(records.map(item=>item.id)).size!==records.length){
     return reply('记录格式无效。');
    }
    const merged=new Map(current.data[group].map(item=>[item.id,item]));
    for(const item of records){
     if(group==='classes'&&!merged.has(item.id))newClassIds.push(item.id);
     merged.set(item.id,item);
    }
    current.data[group]=[...merged.values()];
   }
   if(!validData(current.data))return reply('记录、班级编号或签到重复，或引用了无效班级或学员。');
   for(const [group,records] of changes){
    for(const item of records)await storage.put(group+':'+item.id,select(item,columns[group]));
   }
   if(newClassIds.length){
    for(const [key,account] of await storage.list({prefix:'account:'})){
     const classIds=[...new Set([...account.classIds,...newClassIds])];
     await storage.put(key,{...account,classIds});
    }
   }
   const revision=current.revision+1;
   await storage.put('revision',revision);
   return Response.json({revision});
  });
 }

 async teacher(body,auth){
  return this.storage.transaction(async storage=>{
   const account=await storage.get('account:'+auth.user);
   if(!account||account.disabled||auth.salt!==account.salt)return reply('账号已停用或更新，请重新登录。',401);
   const classes=[];
   for(const classId of account.classIds){
    const course=await storage.get('classes:'+classId);
    if(course)classes.push(select(course,['id','code','name']));
   }
   const dates=attendanceDates();
   if(body.action==='teacher-classes')return Response.json({name:account.name,username:account.username,classes,dates});
   const selectedCourse=classes.find(course=>course.id===body.classId);
   if(!selectedCourse)return reply('该班级未授权给当前教师。',403);
   const canTeach=teacher=>teacher&&!teacher.disabled&&teacher.classIds.includes(selectedCourse.id);
   const classRecords=async()=> (await rows(storage,'attendance')).filter(item=>item.classId===body.classId);
   const students=(await rows(storage,'students')).filter(student=>student.classId===body.classId)
    .sort(compareStudents);
   if(body.action==='teacher-roster'){
    if(!dates.includes(body.date))return reply('实际签到日期只可选择今天或昨天。');
    const records=await classRecords();
    const course=await storage.get('classes:'+body.classId);
    const lesson=classLesson(records,body.date);
    const recorded=new Set(records.filter(item=>item.date===body.date).map(item=>item.studentId));
    const teachers=[...(await storage.list({prefix:'account:'})).values()]
     .filter(canTeach).map(item=>select(item,['username','name']));
    return Response.json({lesson,teachers,remaining:course.hours?Math.max(0,course.hours-lesson):null,
     students:students.map(item=>({...select(item,['id','name']),recorded:recorded.has(item.id)}))});
   }
   if(body.action!=='teacher-submit')return reply('操作无效。',404);
   const {date,start,end,topic,content,submissionId,durationMinutes}=body;
   if(!lessonDate(date)||!lessonDate(start)||!lessonDate(end)||date<start||date>end||!id(submissionId)||
    !lessonDuration(durationMinutes)||!filled(topic,120)||!filled(content,1000)||!Array.isArray(body.studentIds)||!body.studentIds.length||
    body.studentIds.length>500||new Set(body.studentIds).size!==body.studentIds.length){
    return reply('请填写有效的上课日期、上课时长、点名名单、上课主题和学习内容。');
   }
   const teacherUsername=Object.hasOwn(body,'teacherUsername')?body.teacherUsername:account.username;
   if(typeof teacherUsername!=='string'||!/^[a-z0-9._-]{3,40}$/.test(teacherUsername))return reply('请选择有效的本节课教师。');
   const submissionKey='submission:'+auth.user+':'+submissionId;
   const signatureValues=[body.classId,date,start,end,topic,content,body.studentIds,durationMinutes];
   if(teacherUsername!==account.username)signatureValues.push(teacherUsername);
   const signature=JSON.stringify(signatureValues);
   const previous=await storage.get(submissionKey);
   if(previous)return previous.signature===signature?Response.json({count:previous.count}):reply('提交内容已更改，请重新点名。',409);
   if(!dates.includes(date))return reply('实际签到日期只可选择今天或昨天。');
   const teacher=teacherUsername===account.username?account:await storage.get('account:'+teacherUsername);
   if(!canTeach(teacher))return reply('所选教师已停用或没有该班级权限，请刷新后重新选择。',409);
   const studentIds=new Set(students.map(item=>item.id));
   if(body.studentIds.some(studentId=>!studentIds.has(studentId)))return reply('班级名单已变化，请重新选择班级。',409);
   const records=await classRecords();
   const present=new Set(records.filter(item=>item.date===date).map(item=>item.studentId));
   if(body.studentIds.some(studentId=>present.has(studentId))){
    return reply('所选学员中有人当天已有签到，请去掉已签到学员，或请管理员更正原记录。',409);
   }
   const lesson=classLesson(records,date);
   if(!integer(lesson,10000))return reply('课次已达到上限，请联系管理员。',409);
   for(const studentId of body.studentIds){
    const record={id:crypto.randomUUID(),date,studentId,classId:body.classId,lesson,teacher:teacher.name,teacherUsername,
     topic:topic.trim(),content:content.trim(),status:'出勤',durationMinutes};
    await storage.put('attendance:'+record.id,record);
   }
   await storage.put('revision',(await storage.get('revision')??0)+1);
   await storage.put(submissionKey,{signature,count:body.studentIds.length});
   await queueAttendanceNotice(storage,this.env,auth.user+':'+submissionId,{
    teacher:teacher.name,course:[selectedCourse.code,selectedCourse.name].filter(Boolean).join(' · ')||'未命名班级',
    date,minutes:durationMinutes,count:body.studentIds.length,topic:topic.trim(),content:content.trim()
   });
   return Response.json({count:body.studentIds.length});
  });
 }
}
