import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, task, makeProject, suite, success } from "./helpers.js";
import { readJson, writeText } from "../src/utils.js";
import { runTestPlan } from "../src/test_execution.js";
import { buildTestPlan } from "../src/test_plan.js";
import { loopbackListener, reconnectStaleLink, completedDeviceCases, type LinkRecovery } from "../src/hdc_recovery.js";
import { waitForBatchEmulator } from "../src/emulator_unsigned.js";
import { analyzeFeatureEnvy, delegationPlan, extensionDraft, recurringEnvyAdvice } from "../src/analysis/feature_envy.js";
import { changedLineWarnings, surface, editWarnings } from "../src/ide/edit_advice.js";

const endpoint = "127.0.0.1:6022";
function transport(root: string) {
  const calls: string[] = [];
  const log: string[] = [];
  let ready = false;
  const link: LinkRecovery = {
    lock: path.join(root, "device.lock"),
    localOwner: async () => true,
    report: s => log.push(s),
    probe: async args => {
      calls.push(args.join(" "));
      if (args[0] === "list") return endpoint;
      if (args[0] === "tconn") {
        assert.ok(fs.existsSync(link.lock));
        ready = args.length === 2;
        return "";
      }
      if (ready) return args.at(-1) === "const.product.name" ? "emulator" : "true";
      return undefined;
    },
  };
  return { link, calls, log };
}

test("stale visible TCP endpoint is rechecked, reconnected under lock and confirmed booted", async t => {
  const { link, calls, log } = transport(fixture(t));
  assert.equal(await waitForBatchEmulator(link.probe, undefined, undefined, link), true);
  assert.deepEqual(calls.filter(s => s.startsWith("tconn")), ["tconn " + endpoint + " -remove", "tconn " + endpoint]);
  assert.ok(calls.some(c => c.endsWith("bootevent.boot.completed")));
  assert.equal(log.length, 2);
  assert.equal(fs.existsSync(link.lock),false);
});

test("transport recovery refuses competing jobs, ambiguous or remote targets and healthy devices", async t => {
  const {link, calls} = transport(fixture(t));
  const attempt = (id = endpoint) => reconnectStaleLink(link, id, performance.now()+25000);
  for (const id of ["usb", "10.0.0.2:1234", "127.0.0.1:99999", endpoint + "\nother"])
    assert.equal(await attempt(id), false);
  fs.writeFileSync(link.lock,"occupied");
  assert.equal(await attempt(), false);
  assert.equal(fs.readFileSync(link.lock,"utf8"),"occupied");
  fs.unlinkSync(link.lock);
  link.localOwner = async () => false;
  assert.equal(await attempt(),false);
  link.localOwner = async () => true;
  const probe = link.probe;
  for (const result of ["emulator","phone"]) {
    link.probe = (args,n) => args[0] === "list" ? probe(args,n) : Promise.resolve(result);
    assert.equal(await attempt(),false);
  }
  link.probe = async () => endpoint + "\ndevice";
  assert.equal(await attempt(),false);
  assert.equal(calls.some(s => s.startsWith("tconn")),false);
  assert.equal(fs.existsSync(link.lock),false);
});

test("existing lock is retained and a changed target is never accepted after a disconnect", async t => {
  const {link,calls} = transport(fixture(t));
  fs.writeFileSync(link.lock,"my job");
  link.held = true;
  const probe = link.probe;
  link.probe = (args,n) => args[0] === "list" && calls.some(s => s.endsWith("-remove"))
    ? Promise.resolve("other") : probe(args,n);
  assert.equal(await reconnectStaleLink(link,endpoint,performance.now()+25000),false);
  assert.equal(fs.readFileSync(link.lock,"utf8"),"my job");
  assert.equal(calls.includes("tconn "+endpoint),false);
});

test("timed-out collection is replayed under the same lock with fresh matching evidence", async t => {
  const root = fixture(t), p = makeProject(root);
  suite(p.source, "instrument");
  const {link, calls} = transport(root);
  const hdcScript = path.join(root,"probe.cjs");
  const hdc = path.join(root,process.platform === "win32" ? "probe.cmd" : "probe");
  writeText(hdc,process.platform === "win32" ? '@"' + process.execPath + '" "' + hdcScript + '" %*' :
    '#!/bin/sh\nexec "' + process.execPath + '" "' + hdcScript + '" "$@"');
  if (process.platform !== "win32") fs.chmodSync(hdc,0o755);
  writeText(hdcScript,"console.log(process.argv[2]==='list' ? '" + endpoint + "' : 'emulator')");
  const dir = path.join(p.source,"feature/.test/default/intermediates/ohosTest/coverage_data");
  const event = "OHOS_REPORT_STATUS: class=PageTest\nOHOS_REPORT_STATUS: test=case\nOHOS_REPORT_STATUS_CODE: ";
  const complete = event+"1\n"+event+"0\nOHOS_REPORT_RESULT: stream=Tests run: 1, Failure: 0, Error: 0, Pass: 1, Ignore: 0\nOHOS_REPORT_CODE: 0\nTestFinished-ResultCode: 0\n";
  const script = path.join(root,"runner.cjs");
  writeText(script, `
    const fs = require("fs"), dir=${JSON.stringify(dir)};
    if (!fs.existsSync(${JSON.stringify(link.lock)})) process.exit(42);
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(dir+"/coverage.log",${JSON.stringify(complete)});
    if (!fs.existsSync(dir+"/tried")) {
      fs.writeFileSync(dir+"/tried","1");
      setInterval(()=>{}, 1000);
    } else fs.writeFileSync(dir+"/test_result.txt",${JSON.stringify(success())});
  `);
  const env = { ...process.env, ARKTS_TEST_COLLECT_TIMEOUT_SECONDS:"0.7" };
  const code = await runTestPlan(p.taskDir,p.source,buildTestPlan(p.taskDir,p.source),
    [process.execPath,script],env,undefined,{...env,ARKTS_UNSIGNED_HDC:hdc,ARKTS_BATCH_DEVICE_LOCK:link.lock},
    undefined,()=>({...link,held:true}));
  const job = readJson(path.join(p.taskDir,"test-results.json")).jobs[0];
  assert.equal(code,0);
  assert.equal(job.deviceRecovery.status,"HDC_RECONNECTED");
  assert.equal(readJson(job.deviceRecovery.firstAttempt).classification,"TEST_PHASE_TIMEOUT");
  assert.equal(calls.filter(s=>s.startsWith("tconn")).length,2);
  assert.equal(fs.existsSync(link.lock),false);
});

test("a stale-link replay requires complete matching device test events and zero failures", () => {
  const event = "OHOS_REPORT_STATUS: class=Suite\nOHOS_REPORT_STATUS: test=action\nOHOS_REPORT_STATUS_CODE: ";
  const good = event+"1\n"+event+"0\nOHOS_REPORT_RESULT: stream=Tests run: 1, Failure: 0, Error: 0, Pass: 1, Ignore: 0\nOHOS_REPORT_CODE: 0\nTestFinished-ResultCode: 0\n";
  assert.deepEqual(completedDeviceCases(good), [JSON.stringify(["Suite","action"])]);
  for (const bad of [good.replace("Failure: 0","Failure: 1"),good.replace("test=action","test=other"),
    good.replace("Pass: 1","Pass: 2"),good.replace("CODE: 0","CODE: -1"),good.replace("ResultCode: 0","ResultCode: -1"),good+good])
    assert.equal(completedDeviceCases(bad),undefined);
});

test("extension extraction preserves modifiers and leaves interleaved or ambiguous chains alone", () => {
  const src = "@Extend(Button)\nfunction decorate() {\n  .fontColor(Color.Red)\n  .backgroundColor(getColor())\n  .width(10)\n  .padding(0);\n}";
  const target = task("/tmp","feature-envy","Panel.ets","decorate");
  const result = extensionDraft(target,src)!;
  assert.match(result,/\.backgroundColor\(getColor\(\)\)\n  \.decorateLayout\(\);/);
  assert.match(result,/@Extend\(Button\)\nfunction decorateLayout\(\) \{\n  \.width\(10\)\n  \.padding\(0\);/);
  const literal = src.replace("Color.Red", "$r('app.color.brand')").replace("getColor()", "resolve('a)b')");
  const styled = extensionDraft(target,literal);
  assert.ok(styled?.includes("$r('app.color.brand')"));
  assert.ok(styled?.includes("resolve('a)b')"));
  const a = analyzeFeatureEnvy(target,src);
  assert.equal(a.ownershipKind,"sdk-object");
  assert.match(delegationPlan(a).join(" "),/@Extend\(Button\)/);
  for(const bad of [src.replace(".padding(0)",".fontSize(11)"), src.replace("@Extend(Button)","// @Extend(Button)"),
    src.replace(".width(10)",".width(10) // comment"),src+"\nfunction decorateLayout() {}"])
    assert.equal(extensionDraft(target,bad),undefined);
});

test("ownership guidance covers nested optional chains and preserves both mutation endpoints", () => {
  const a=analyzeFeatureEnvy(task("/tmp"),"class Screen {\n  work() {\n this.title = this.store?.record?.title;\n this.count = this.store.record.count;\n this.key = this.store.record.key;\n  }\n}");
  assert.match(delegationPlan(a).join(" "),/this\.store\.record.*title, count, key/);
  const plan=delegationPlan({fieldTransfers:[{from:"this.backend.item",to:"this.buffer",sourceType:"Row from a",destinationType:"Row from b",fields:["left","right"]}]}).join(" ");
  assert.match(plan,/Row from a.*Row from b/);
  const hit=(key:string,n:number)=>({stage:"smell",issues:[{reason:"Method 'run' is feature-envious toward '"+key+"' (ATFD="+n+", LDA=0.10)"}]});
  assert.match(recurringEnvyAdvice(hit("Data|undefined",10),hit("@pkg/file.ets: Data",7)),/ATFD=10.*ATFD=7/);
  assert.equal(recurringEnvyAdvice(hit("A",10),hit("B",9)),"");
});

test("source inspection only reports added long lines and actual new expressions", () => {
  const old="a".repeat(180)+"\n";
  assert.deepEqual(changedLineWarnings("A",old,old+"short\n"),[]);
  assert.match(changedLineWarnings("A",old,old+"b".repeat(121))[0],/A:2.*121/);
  const before={ a:surface("const msg = 'Object.assign(one, two)';") };
  assert.deepEqual(editWarnings(before,{a:surface("// JSON.parse(JSON.stringify(x))")}),[]);
  const alerts=editWarnings(before,{a:surface("Object.assign(a,b); JSON.parse(JSON.stringify(x)); c.attributeModifier(m)")});
  assert.equal(alerts.length,3);
});

test("local listener identification excludes established peers, prefix collisions and ambiguous ports", () => {
  const match = "  TCP    " + endpoint + "    0.0.0.0:0    LISTENING    1234";
  const peers = "TCP " + endpoint + " 127.0.0.1:3567 ESTABLISHED 42\n" + match.replace(endpoint, endpoint+"0");
  assert.equal(loopbackListener(peers, endpoint),undefined);
  assert.equal(loopbackListener(peers+"\r\n"+match, endpoint),"1234");
  assert.equal(loopbackListener(match+"\n"+match, endpoint),undefined);
});
