import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from renderer_gemini import patch_gemini_models


# The isolated hooks run without a browser, native credentials or UI interaction.
SOURCE = """
function agyLabParsePick(value){}
function service(g){return {getUserStatus:async()=>g(u=>u.getUserStatus(Dc(Afa,{})))}}
function cloud(b){return b.getAvailableModels(Dc(ufa,{forceRefresh:!0}))}
async function status(a){
  const k=x=>x,l=k,f=()=>false;
  if(typeof a.getUserStatus!=="function")h==="clearStatus"&&p(MB(Dc(I.UserStatusSchema)));else{var {userStatus:m}=l(await k(a.getUserStatus()));if(!f()){return m}}
}
function option(a){return {label:a.label,value:a.modelOrAlias.choice.value,modelUrl:a.modelUrl,modelId:a.modelId||void 0}}
function roles(a,b){return a.filter(f=>!agyLabIsExecutorCompanion(f))}
function defaultRole(a,b,c){for(let f of b==="orchestrator"?c.orchestrators:c.executors)if(b=a.filter(g=>g.modelId!==void 0&&g.modelId.replace(suffix,"")===f),b.length>0)return b.find(g=>true)}
var select=(a,b)=>{var c=scope(a,b);return read((0,F.useCallback)(d=>lookup(d,a,b,c),[a,b,c]))};
function catalog(a,b){return b===void 0?local(a):remote(a,b)}
function lookup({visibleModelConfigs:a,customModels:b,modelSorts:c},d){}
function resolve(a,b,c){
  const m=true,agyReady=pref("agyLabRoleSettingsReady",m),r=read(local),t=flags;
  const agyRoles=(0,F.useMemo)(()=>b,[b]);return b===null?null:agyRoles}

function send(g,k,b,c){const a=0,l=resolve(a,b,c),m=g?.modelAlias,n=g?.value,p=g?.label,q=g?.isCustom,
  v=(0,F.useMemo)(()=>{if(q&&p){var D=k?.customModels?k.customModels[p]:void 0;return D}},[q,p,k]);
  if(l===null)return null;
  return {planModel:l?.planModel??n,customModelInfoOverride:v,...(l?{executionModel:l.executionModel}:{})};
}
function override(c){var a,b={};a=c.isCustom&&c.label&&a?a(c.label):void 0;if(c=c.value)b={planModel:c,customModelInfoOverride:a};return b}
function help(l,b){l.value&&(b.plannerConfig.planModel=l.value,l.value!==I.Model.GOOGLE_GEMINI_INTERNAL_BYOM&&(b.plannerConfig.customModelInfoOverride=void 0));return b.plannerConfig}
function note(Q){const message="Using your Gemini API key";const props={selectedModel:Q,setSelectedModel:null};return message}
"""

CHECK = """
const assert=require('node:assert/strict');
const Dc=(_,value)=>value,ufa={},Afa={};
const state={},pref=()=>true,read=f=>f(state),scope=(a,b)=>b,flags={orchestrators:[],executors:[]};
const local=()=>state.choices,remote=()=>({visibleModelConfigs:[{value:2200,modelId:'remote'}]});
const suffix=/-high$/;
const I={Model:{GOOGLE_GEMINI_INTERNAL_BYOM:326,PLACEHOLDER_M1200:2200,PLACEHOLDER_M1201:2201,PLACEHOLDER_M1202:2202}};
const F={useMemo:f=>f()},agyLabIsExecutorCompanion=()=>false;
const window={__agyLabBridge:{invoke:async()=>({
 orchestrator:{id:'gemini-pro-orchestrator-lab',model:'MODEL_PLACEHOLDER_M1201'},models:[{id:'agy-ext-x',displayName:'GPT',model:'MODEL_PLACEHOLDER_M1200',maxTokens:640000,maxOutputTokens:128000}],
 roleModels:[{id:'agy-ext-other',displayName:'Other',model:'MODEL_PLACEHOLDER_M1202',maxTokens:481000,maxOutputTokens:128000}]})}};
const userStatus={isUsingLocalGeminiApiKey:true,cascadeModelConfigData:{
  clientModelConfigs:[{modelOrAlias:{choice:{value:42}},label:'Gemini',modelId:'gemini'}],
  clientModelSorts:[{name:'Recommended',groups:[{modelLabels:['Gemini']}]}]}};
(async()=>{
 const result=await status({getUserStatus:async()=>({userStatus})});
 const localAgent=service(fn=>fn({getAvailableModels:async arg=>{
   assert.equal(arg.forceRefresh,false);
   return {response:{models:{gemini:{maxTokens:1048576,maxOutputTokens:65536,private:'omit'},other:{maxTokens:9}}}};
 }}));
 assert.deepEqual(await agyLabLocalPlannerModels(localAgent,userStatus.cascadeModelConfigData.clientModelConfigs),
   [{id:'gemini',maxTokens:1048576,maxOutputTokens:65536}]);
 const choices=result.cascadeModelConfigData.clientModelConfigs.map(option);
 state.choices=choices;
 const [native,row,external]=choices;
 assert.equal(external.value,2200);
 assert.deepEqual(roles([native,external],"executor"),[native,external]);
 assert.deepEqual(roles([native,external],"orchestrator"),[native,external]);
 assert.equal(defaultRole([external,native],"orchestrator",flags),native);
 assert.equal(defaultRole([external],"orchestrator",flags),undefined);
 assert.equal(defaultRole([native,{agyLabKeyNative:true,modelId:"gemini-flash",value:43}],"executor",flags).value,43);
 assert.equal(send(native).planModel,42);
 assert.equal(send(native).customModelInfoOverride,undefined);
 const planned=send(external);
 assert.equal(planned.planModel,326);
 assert.equal(planned.customModelInfoOverride.modelName,'gemini-api://127.0.0.1/models/agy-ext-x');
 const pair={planModel:2200,executionModel:42};
 assert.deepEqual(send(row,null,pair),{...planned,executionModel:42});
 assert.equal(pair.planModel,2200);
 assert.deepEqual(resolve(0,pair,'remote-agent'),pair);
 assert.equal(send(row,null,null),null);
 assert.equal(send(row,null,undefined),null);
 const same=send(row,null,{planModel:2200});
 assert.equal(same.executionModel,undefined);
 assert.equal(same.customModelInfoOverride.vertexModelId,undefined);
 assert.equal(same.customModelInfoOverride.modelName,planned.customModelInfoOverride.modelName);
 const mixed=send(row,null,{planModel:42,executionModel:2200});
 assert.equal(mixed.planModel,42);
 assert.equal(mixed.executionModel,0x4c410146);
 assert.deepEqual(mixed.customModelInfoOverride,{vertexModelId:'gemini-api://127.0.0.1/models/agy-ext-x0064000000128000'});
 const both=send(row,null,{planModel:2200,executionModel:2202});
 assert.equal(both.planModel,326);
 assert.equal(both.executionModel,mixed.executionModel);
 assert.equal(both.customModelInfoOverride.modelName,planned.customModelInfoOverride.modelName);
 assert.equal(both.customModelInfoOverride.maxTokens,640000);
 assert.equal(both.customModelInfoOverride.vertexModelId,'gemini-api://127.0.0.1/models/agy-ext-other0048100000128000');
 assert.equal(external.agyLabByok.vertexModelId,undefined);
 assert.equal(send(row,null,{planModel:9999,executionModel:2200}),null);
 assert.equal(send(row,null,{planModel:2200,executionModel:9999}),null);
 assert.deepEqual(help(row,{plannerConfig:planned}),planned);
 assert.equal(note(row),'Each model uses its own connection');
 assert.equal(send(row,null,{planModel:42,executionModel:43}).customModelInfoOverride,undefined);
 assert.deepEqual(override(external),planned);
 assert.deepEqual(help(external,{plannerConfig:override(external)}),planned);
 assert.equal(note(external),'Using your Lab connection');
 assert.equal(note(native),'Using your Gemini API key');
})().catch(e=>{console.error(e);process.exitCode=1});
"""


class GeminiRendererTest(unittest.TestCase):
    def test_lab_slots_map_to_native_custom_requests_only_when_sending(self):
        result = subprocess.run(["node", "-"], input=patch_gemini_models(SOURCE) + CHECK,
                                capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_refuses_partial_integration_after_a_host_change(self):
        with self.assertRaisesRegex(RuntimeError, "Gemini request settings"):
            patch_gemini_models(SOURCE.replace("q&&p", "p&&q"))

    def test_2411_preserves_manual_refresh_and_uses_cached_catalogue_for_lab(self):
        source = SOURCE.replace(
            "getUserStatus:async()=>g(u=>u.getUserStatus(Dc(Afa,{})))",
            "getUserStatus:async v=>g(x=>x.getUserStatus(Dc(Afa,v?.forceRefresh?{forceRefresh:!0}:{})))",
        ).replace("l(await k(a.getUserStatus()))", "l(await k(true?a.getUserStatus({forceRefresh:!0}):a.getUserStatus()))")
        source = source.replace("lookup(d,a,b,c)", "lookup(d,a,b,c,!0)").replace(
            "v=(0,F.useMemo)(()=>{if(q&&p){var D=k?.customModels?k.customModels[p]:void 0;return D}},[q,p,k])",
            "u=(0,F.useMemo)(()=>{if(q&&p)return lookupInfo(p,{customModels:k})},[q,p,k])",
        ).replace("customModelInfoOverride:v", "customModelInfoOverride:u")
        source = source.replace('const message="Using your Gemini API key";',
            'let message,manage;true&&(message=chrome.i18n.getMessage("1"),manage=chrome.i18n.getMessage("2"));'
            'const marker="model-selector-api-key-note";')
        scenario = CHECK.replace("const state={}", """const chrome={i18n:{getMessage:()=>"Using your Gemini API key"}};
const state={}""").replace("const result=await status", """
 const calls=[];
 const primary=service(fn=>fn({getUserStatus:async opts=>{calls.push(opts);return {userStatus}}}));
 await primary.getUserStatus();
 await status(primary);
 assert.deepEqual(calls,[{},{forceRefresh:true}]);
 const result=await status""")
        result = subprocess.run(["node", "-"], input=patch_gemini_models(source) + scenario,
                                capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
