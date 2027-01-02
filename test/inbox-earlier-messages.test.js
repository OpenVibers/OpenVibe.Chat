'use strict';
// Isolated ordinary pagination data: the existing conversation has already been selected.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../server/inbox/inbox.js'), 'utf8');
const start = source.indexOf('async function messagesPage(');
assert.ok(start >= 0, 'an earlier-page reader exists');
const code = source.slice(start, source.indexOf('async function openConversationFor', start));
let rows = Array.from({length: 201}, (_,i)=>({id:i+1,body:'Example '+(i+1)}));
const db = { all: async (statement, args) => {
    assert.match(statement,/ORDER BY id DESC LIMIT/);
    if (args.length === 3) assert.match(statement,/id < \?/);
    assert.equal(args.at(-1),201);
    return rows.filter(r => args.length === 2 || r.id < args[1]).slice().reverse().slice(0,args.at(-1));
} };
const page = new Function('db','linkCards','msgShape',code+'\nreturn messagesPage;')(db,{hydrate:async()=>{}},m=>m);
(async()=>{
    const first=await page({id:'example'});
    assert.deepEqual(first.messages.map(m=>m.id),Array.from({length:200},(_,i)=>i+2));
    assert.equal(first.more,true);
    const last=await page({id:'example'},{before:2});
    assert.deepEqual(last.messages.map(m=>m.id),[1]);
    assert.equal(last.more,false);
    rows=rows.slice(0,200);
    assert.equal((await page({id:'example'})).more,false,'exactly 200 needs no earlier control');
    assert.deepEqual(await page({id:'example'},{before:1}),{messages:[],more:false});
    console.log('inbox earlier messages: 201/200/one/empty numeric controls');
})().catch(e=>{console.error(e);process.exitCode=1;});
