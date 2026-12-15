import json
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

from renderer_patch import patch_source
from renderer_roles import ROLE_FILTER, replace_one


NATIVE_PICKER = (
    'const asOption=d=>d;'
    'function sortedOptions(a,b){var c=new Map;'
    'a.forEach(d=>{var f=asOption(d);f&&c.set(d.label,f)});return b.map(label=>c.get(label))}'
    'const E$=/-(low|medium|high|xhigh|max)$/;'
    'function choices(a,b,c){var d=new Set(b==="orchestrator"?c.orchestrators:c.executors);'
    'return a.filter(f=>!f.disabled&&!f.isCustom&&f.value!==0&&!f.coordinator&&'
    'f.modelId!==void 0&&d.has(f.modelId.replace(E$,"")))}'
)

# The relevant host contracts, with React hooks evaluated synchronously and the
# coordinator's server-managed default represented by an absent request override.
NATIVE_REQUEST_CORE = """
const G={Model:{UNSPECIFIED:0,PLACEHOLDER_M7:7}},K={},ic=(_,value)=>value;
const F={
    Fragment:"Fragment",
    useMemo:fn=>fn(),
    useContext:ctx=>ctx,
    useId:()=>"id",
    useRef:v=>({current:v}),
    useCallback:fn=>fn,
    createElement:(type,props,...children)=>({type,props:props??{},children}),
};
const actions={orchestratorModelPicked:payload=>payload},pick=actions.orchestratorModelPicked;
const source={rootProvider:{getState:()=>({userConfig:{userSettings:prefs}})},serverUserConfigReceived:true};
let prefs={orchestratorModel:525,orchestratorExecutorModel:1202},current=0,selectedModelId="coordinator";
let catalog=[525,532,1202,1205].map(value=>({value,modelId:String(value),label:`Model ${value}`}));
const roles={orchestrators:['532'],executors:['525']},read=selector=>selector();
const localPrefs=new Map(),emptyMap=new Map(),emptyArr=[];
function pref(key,enabled=true){const a=source,c=localPrefs;if(!enabled&&key.startsWith("orchestrator"))return;switch(key){
case "contextUsageIndicatorEnabled":return a.rootProvider.getState().userConfig?.userSettings?.contextUsageIndicatorEnabled??c?.get("contextUsageIndicatorEnabled")==="true";
case "orchestratorModel":return a.rootProvider.getState().userConfig?.userSettings?.orchestratorModel??G.Model.UNSPECIFIED;
case "orchestratorExecutorModel":return prefs.orchestratorExecutorModel??0;}}
const selected=()=>({modelId:selectedModelId,value:900,label:"Orchestrator"}),host=()=>({settings:{isVisible:()=>true}});
const eligible=(id,options)=>options.some(option=>option.value===id)?id:0;
const isCoord=id=>id==="coordinator",isOrch=opt=>opt?.modelId==="coordinator";
const pickDef=(opts,role)=>opts.find(o=>o.value===(role==="orchestrator"?532:525))??opts[0];
const buildIdx=opts=>new Map(opts.map(o=>[o.value,o]));
const fmtOpt=opt=>opt.label;
const buildRows=opts=>opts.map(option=>({kind:"model",option}));
const closeMenuHook=()=>()=>{},Sub="Sub",Trig="Trig",Pop="Pop",Item="Item",Sep="Sep",Radio="Radio",RadioItem="RadioItem";
let providerCtx=null,lastSelected=null;
const Provider={Provider:"Provider"},useCtx=()=>providerCtx;
function renderProvider(){
    const a={modelOptions:catalog,open:true,orchestratorPick:{model:current,select:v=>{current=v}},setSelectedModel:v=>{lastSelected=v},selectedModel:selected()};
    var b=a.setSelectedModel,c={},f=!1,g=!1,k=void 0,l=emptyMap,m=!0,n=roles,p=(0,F.useMemo)(()=>m?choices(a.modelOptions,"orchestrator",n):emptyArr,[m,a.modelOptions,n]),q=(0,F.useMemo)(()=>m?choices(a.modelOptions,"executor",n):emptyArr,[m,a.modelOptions,n]),r=p.length>0,t=(0,F.useMemo)(()=>pickDef(p,"orchestrator",n),[p,n]),v=(0,F.useMemo)(()=>p.length>0?buildIdx(p,k):emptyMap,[p,k]),w=[];
    const el=F.createElement(Provider.Provider,{value:{...a,setSelectedModel:b,customModels:[],supportsCustomModels:!1,showCustomModelHeader:!1,isModelListLoading:!1,groups:w,effortIndex:l,hideThinkingEffort:f,orchestratorPlanners:p,orchestratorExecutors:q,orchestratorPlannerIndex:v,orchestratorDefaultPlanner:t,bestOfNConfig:c}});
    providerCtx=el.props.value;
    return providerCtx;
}
const emptyRole={defaultPlanner:G.Model.UNSPECIFIED,isSettingsCustom:!1,isServerDefault:!1,planner:G.Model.UNSPECIFIED,setOverride:void 0};
function gateRole(a){return a!==void 0}
function useRoleState(a,b,c,d,f){b=gateRole(b?c:void 0);var g=pref("orchestratorModel",b)??G.Model.UNSPECIFIED,h=pref("orchestratorExecutorModel",b&&f&&d.length>0)??G.Model.UNSPECIFIED;if(!b||!c)return emptyRole;b=eligible(g,a);d=f?eligible(h,d):G.Model.UNSPECIFIED;d=b!==G.Model.UNSPECIFIED||d!==G.Model.UNSPECIFIED;h=f&&c.model==="default";a=c.model==="default"?G.Model.UNSPECIFIED:eligible(c.model,a);f=f&&(h||a===G.Model.UNSPECIFIED&&!d);return{defaultPlanner:b,isSettingsCustom:d,isServerDefault:f,planner:f?G.Model.UNSPECIFIED:a!==G.Model.UNSPECIFIED?a:b,setOverride:c.select}}
var PickerMenu=({rows:a,index:b,selected:c,defaultModelOption:d,onPick:f,defaultOption:g,submenuCollisionBoundary:h,hideThinkingEffort:k=!1,veKey:l})=>{var m=closeMenuHook();(0,F.useContext)(Provider);var n=t=>{if(l!==void 0)a:switch(t){case "default":break a;case "model":break a;case "effort_level":break a;default:throw Error(`Unhandled orchestrator option kind: ${t}`);}};return F.createElement(F.Fragment,null,g&&F.createElement(F.Fragment,null,F.createElement(Item,{"data-testid":"orchestrator-picker-default",selected:g.selected,onClick:t=>{n("default",t.currentTarget);g.onPick();m()}},F.createElement("span",{className:"truncate"},"Default (Gemini Pro)")),a.length>0&&F.createElement(Sep,null)),a.map(t=>{return F.createElement(Sub,{key:t.option.value,title:t.option.label},F.createElement(Trig,{selected:c?.value===t.option.value,"data-testid":"orchestrator-picker-row","data-model-base":t.option.label,onDesktopClick:()=>{f(t.option);m()}},F.createElement("span",null,t.option.label)),F.createElement(Pop,{side:"right",align:"start",collisionBoundary:h,className:"min-w-40"},F.createElement(Radio,null,F.createElement(RadioItem,null,F.createElement("span",{"data-testid":"orchestrator-picker-effort"},"High")))))}))};
function renderTrigger(){
    renderProvider();
    var {selectedModel:g,bestOfNConfig:h,effortIndex:k,hideThinkingEffort:l,orchestratorPlanners:m,orchestratorExecutors:n,orchestratorPlannerIndex:p,orchestratorDefaultPlanner:q,orchestratorPick:r,contextWindow:t}=useCtx(),v=isOrch(g)&&m.length>0,{isServerDefault:w,planner:x}=useRoleState(m,v,r,n,v&&isCoord(g?.modelId)),{label:I,tooltipContent:L,effortLabel:M,hasEffort:N,plannerLabel:O}=(0,F.useMemo)(()=>{var V=g?.label??"No Model Selected",X="",aa="",Z=!1,Y="",W=[];g&&(v?(V="Orchestrator",Y=w?"Default (Gemini Pro)":(Y=m.find(T=>T.value===x)??q)?fmtOpt(Y,p,l):""):(V=g.label));return{label:V,tooltipContent:X,effortLabel:aa,hasEffort:Z,plannerLabel:Y}},[g,h,k,l,v,m,p,q,w,x]);
    return {label:I,tooltipContent:L,plannerLabel:O};
}
function renderOrchestratorRow(){
    renderProvider();
    var a=selected(),{setSelectedModel:b,selectedModel:c,bestOfNConfig:d,effortIndex:f,hideThinkingEffort:g,orchestratorPlanners:h,orchestratorExecutors:k,orchestratorPlannerIndex:l,orchestratorDefaultPlanner:m,orchestratorPick:n,contextWindow:p}=useCtx(),q=isOrch(a)&&h.length>0,r=isOrch(c),t=r&&c&&!c.disabled?c:a,v=q&&isCoord(t.modelId),{defaultPlanner:w,isSettingsCustom:x,isServerDefault:y,planner:z,setOverride:A}=useRoleState(h,q,n,k,v),B=(0,F.useMemo)(()=>q?buildRows(h,l):[],[q,h,l]);
    if(q&&A){var J,I,L;let ea=h.find(ha=>ha.value===w)??m;J=y?void 0:h.find(ha=>ha.value===z)??ea;I=y?"Default (Gemini Pro)":J?fmtOpt(J,l,g):"The Orchestrator's own planner";L=()=>{A(x?"default":G.Model.UNSPECIFIED);b(t)};return F.createElement(Sub,{title:"Orchestrator"},F.createElement(Trig,{selected:r,"data-testid":"model-selector-orchestrator","data-model-label":"Orchestrator",onDesktopClick:()=>{b(t)}},F.createElement("span",null,"Orchestrator"),F.createElement("span",{"data-testid":"model-selector-orchestrator-model",className:"min-w-0"},I),F.createElement("span",null,"New")),F.createElement(Pop,{side:"right",align:"start",className:"min-w-56"},F.createElement(PickerMenu,{rows:B,index:l,selected:r?J:void 0,defaultOption:v?{selected:r&&y,onPick:L}:void 0,defaultModelOption:ea,onPick:ha=>{ha=ha.value;A((v?x&&ha===ea?.value:ha===ea?.value)?G.Model.UNSPECIFIED:ha);b(t)},submenuCollisionBoundary:"viewport",hideThinkingEffort:g,veKey:"v211"})))}
}
function findSubmenuProps(){
    const row=renderOrchestratorRow();
    return row.children[1].children[0].props;
}
function choose(option,role="planner"){
    const props=findSubmenuProps();
    if(option==="default"){props.defaultOption.onPick();return;}
    if(role==="executor"){props.agyLabRoles.executor.onPick({value:option});return;}
    props.onPick({value:option});
}
function pair(d,{planner,executor,defaultPlanner,defaultExecutor}){
    if(!planner&&!executor)return;
    planner=planner||defaultPlanner;executor=executor||defaultExecutor;
    if(planner&&executor)return planner===executor?{planModel:planner}:{planModel:planner,executionModel:executor};
}
function request(a,b=!0,c){var d=selected(a,c)?.modelId,f=host().settings?.isVisible("orchestratorModel")??!1;
    var m=b&&f,n=current,p=pref("orchestratorModel",m)??G.Model.UNSPECIFIED,
    q=pref("orchestratorExecutorModel",m)??G.Model.UNSPECIFIED,r=read(()=>catalog),t=roles;b=(0,F.useMemo)(()=>{
    if(m){{let y=choices(r,"orchestrator",t),z=choices(r,"executor",t),A=532,B=525;if(n==="default")var x={planner:G.Model.UNSPECIFIED,executor:G.Model.UNSPECIFIED,defaultPlanner:A,defaultExecutor:B};else x=eligible(n,y),x={planner:x!==G.Model.UNSPECIFIED?x:eligible(p,y),executor:eligible(q,z),defaultPlanner:A,defaultExecutor:B}}x=pair(d,x)}else x=void 0;return x},[m,d,r,n,p,q,t]);var v=b?.planModel,w=b?.executionModel;return(0,F.useMemo)(()=>v===void 0?void 0:w===void 0?{planModel:v}:{planModel:v,executionModel:w},[v,w])}
"""

NATIVE_REQUEST = NATIVE_REQUEST_CORE + """
function config(a,{orchestratorModels:b=true}={}){
    const l=request(a,b),t=true;
    return (0,F.useMemo)(()=>{if(t)return ic(K.CascadeConfigSchema,{plannerConfig:ic(K.CascadePlannerConfigSchema,{
        planModel:l?.planModel??900,planExecuteConfig:l?.executionModel?{executionModel:l.executionModel}:undefined})})},[l,t]);
}
function composer(a){
    const on=true,active=false,h=undefined,ids=[],cfg=config(a,{orchestratorModels:on,fallbackConversationId:h}),
    reason=!active||ids.includes(a)?void 0:`The selected project can't be found.`;
    return {reason};
}
function send(){const c=config();if(!c)throw Error("No base config available");return c.plannerConfig}
function feedback(){const n=config(),get=()=>n||ic(K.CascadeConfigSchema,{plannerConfig:ic(K.CascadePlannerConfigSchema,{planModel:G.Model.PLACEHOLDER_M7,plannerTypeConfig:{}})});return get().plannerConfig}
async function start(B,U,m){U.features.storageService&&!m&&(B.dispatch(startNative(U.features.storageService)))}
"""


# 2.39 keeps the cached config, role request and the live configuration getter together.
MODERN_REQUEST = NATIVE_REQUEST_CORE + """
let revision=1,settingsAvailable=true,missingWorkspace=false,machineLoading=false;
function buildConfig(revision,roles){
    return {revision,planModel:roles?.planModel??900,executionModel:roles?.executionModel};
}
function resolveConfig(a,{orchestratorModels:b=true}={}){
    const pair=request(a,b),ready=settingsAvailable,snapshot=revision;
    var cached=(0,F.useMemo)(()=>{if(ready)return buildConfig(snapshot,pair)},[snapshot,ready,pair]),live=(0,F.useCallback)(()=>{if(cached&&ready){let fresh=revision;return buildConfig(fresh,pair)}},[cached,ready,pair]),roleRequest=b?pair:void 0;return(0,F.useMemo)(()=>({config:cached,orchestratorRequest:roleRequest,getLiveConfig:live}),[cached,roleRequest,live]);
}
var config=(a,b)=>resolveConfig(a,b).config;
function composer(a){
    const workspaceReason=missingWorkspace?`The selected project can't be found.`:void 0;
    const on=true,h=undefined,cc=config(a,{orchestratorModels:on,fallbackConversationId:h}),
    restricted=false,otherReason=void 0,
    reason=restricted?otherReason:workspaceReason??(machineLoading?"The models of this machine are still loading.":void 0);
    return {reason};
}
function send({config:c,getLiveConfig:f}){
    var m=f?f():c;if(!m)throw Error("No base config available");return m;
}
function feedback(){const n=config(),get=()=>n||ic(K.CascadeConfigSchema,{plannerConfig:ic(K.CascadePlannerConfigSchema,{planModel:G.Model.PLACEHOLDER_M7,plannerTypeConfig:{}})});return get().plannerConfig}
async function start(B,U,m){U.features.storageService&&!m&&(B.dispatch(startNative(U.features.storageService)))}
"""


def run_renderer(source, scenario):
    return json.loads(subprocess.check_output(["node"], input=source + scenario, text=True))


class RendererRolesTest(unittest.TestCase):
    def test_context_indicator_uses_host_usage_and_limit_without_interception(self):
        indicator = """
        function summarize(a) {
            var c=a.estimatedTokensUsed,d=a.maxContextTokens;a=a.tokenGroups;
            return [c,d];
        }
        """
        result = run_renderer(patch_source(NATIVE_PICKER + MODERN_REQUEST + indicator), """
            const usage = (used, max) => summarize({estimatedTokensUsed:used,maxContextTokens:max,tokenGroups:[]});
            console.log(JSON.stringify([usage(368704, 512000), usage(30899, 353000), usage(368704, 353000)]));
        """)
        self.assertEqual(result, [[368704, 512000], [30899, 353000], [368704, 353000]])

    def test_context_indicator_defaults_on_and_respects_native_preferences(self):
        result = run_renderer(patch_source(NATIVE_PICKER + NATIVE_REQUEST), """
            const key='contextUsageIndicatorEnabled', readValue=()=>pref(key), values=[readValue()];
            localPrefs.set(key,'false');values.push(readValue());
            prefs[key]=true;values.push(readValue());
            localPrefs.set(key,'true');prefs[key]=false;values.push(readValue());
            delete prefs[key];values.push(readValue());
            console.log(JSON.stringify(values));
        """)
        self.assertEqual(result, [True, False, True, False, True])

    def test_context_indicator_enables_hover_only_on_its_native_trigger(self):
        popovers = """
            const Button$="Button";
            const context=F.createElement(Trig,{asChild:!0},F.createElement(Button$,
              {className:"ring","data-testid":"context-usage-indicator"}));
            const other=F.createElement(Trig,{asChild:!0},F.createElement(Button$,{"data-testid":"other-indicator"}));
        """
        result = run_renderer(patch_source(NATIVE_PICKER + NATIVE_REQUEST + popovers), """
            console.log(JSON.stringify([context.type,context.props,context.children[0].props,other.props]));
        """)
        self.assertEqual(result, [
            "Trig",
            {"asChild": True, "openOnHover": True, "delay": 250, "closeDelay": 150},
            {"className": "ring", "data-testid": "context-usage-indicator"},
            {"asChild": True},
        ])

    def test_both_roles_offer_the_same_eligible_models(self):
        result = run_renderer(patch_source(NATIVE_PICKER + NATIVE_REQUEST), """
            const options = [
                {modelId: 'planner-high'}, {modelId: 'executor'}, {modelId: 'chat-only'},
                {modelId: 'agy-ext-local'}, {modelId: 'agy-ext--exec-local'}, {modelId: 'disabled', disabled: true},
                {modelId: 'custom', isCustom: true}, {modelId: 'coordinator', coordinator: true},
                {modelId: 'alias', value: 0}, {},
            ];
            console.log(JSON.stringify(['orchestrator','executor'].map(role =>
                choices(options,role,roles).map(option=>option.modelId))));
        """)
        expected = ["planner-high", "executor", "chat-only", "agy-ext-local"]
        self.assertEqual(result, [expected, expected])

    def test_issue_20_from_explicit_pick_to_user_message(self):
        source = NATIVE_PICKER + NATIVE_REQUEST
        scenario = """
            choose(525);
            const pin=current, initial=send();
            source.serverUserConfigReceived=false;prefs={};
            function attempt(fn){try{return fn()}catch(error){return error.message}}
            const cold=[attempt(send),attempt(feedback),composer('conversation').reason];
            source.serverUserConfigReceived=true;prefs={orchestratorModel:532,orchestratorExecutorModel:1205};
            const next=send();
            catalog=catalog.filter(model=>model.value!==1205);
            const missing=[attempt(send),attempt(feedback)];
            choose('default');
            const reset=send();
            console.log(JSON.stringify({pin,initial,cold,next,missing,reset}));
        """
        baseline = replace_one(source, ROLE_FILTER, r"\1", "role filter")
        old = run_renderer(baseline, scenario)
        self.assertEqual(old["pin"], 0)
        self.assertEqual(old["cold"][0], {"planModel": 900})
        fixed = run_renderer(patch_source(source), scenario)
        self.assertEqual(fixed["pin"], 525)
        self.assertEqual(fixed["initial"], {"planModel": 525, "planExecuteConfig": {"executionModel": 1202}})
        self.assertEqual(fixed["next"], {"planModel": 525, "planExecuteConfig": {"executionModel": 1205}})
        for message in fixed["cold"] + fixed["missing"]:
            self.assertIn("Orchestrator Settings", message)
        self.assertEqual(fixed["reset"], {"planModel": 900})

    def test_corrupted_conversation_pick_cannot_silently_use_global_roles(self):
        result = run_renderer(patch_source(NATIVE_PICKER + MODERN_REQUEST), """
            current=-1;
            const invalid=resolveConfig('damaged');
            current=agyLabPickRole(current, 'planner', 532);
            const valid=resolveConfig('damaged');
            console.log(JSON.stringify([invalid.config,invalid.getLiveConfig(),valid.config]));
        """)
        self.assertEqual(result, [None, None, {"revision": 1, "planModel": 532, "executionModel": 1202}])

    def test_localized_role_defaults_and_loading_message_survive_2411(self):
        source = NATIVE_PICKER + MODERN_REQUEST
        start, end = source.index("function pref("), source.index("const selected=")
        source = source[:start] + """
const chrome={i18n:{getMessage:id=>id==="100"?"Loading models":"Native planner"}};
function pref(key){
    const a=source,c=localPrefs,h={read:m=>prefs[m]},map=new Map(Object.keys(prefs).map(k=>[k,k]));
    const service={getPrefValue:l=>{var m=map.get(l);m?l=h.read(m):(m=c?.get(l),l=m);return l}};
    return service.getPrefValue(key);
}
const indicator=localPrefs?.get("contextUsageIndicatorEnabled")==="true";
""" + source[end:]
        source = source.replace("A=532,B=525;", "B=532,A=525;").replace(
            "defaultPlanner:A,defaultExecutor:B", "defaultPlanner:B,defaultExecutor:A")
        source = source.replace('I=y?"Default', 'I=chrome.i18n.getMessage("101");I=y?"Default').replace(
            '"The Orchestrator\'s own planner";L=', 'I;L=').replace("PickerMenu,{rows:", "PickerMenu,\n{rows:")
        source = source.replace(
            'reason=restricted?otherReason:workspaceReason??(machineLoading?"The models of this machine are still loading.":void 0);',
            'disabled=false,loading=chrome.i18n.getMessage("100"),empty=void 0,'
            'reason=restricted?otherReason:disabled?empty:workspaceReason??empty??(machineLoading?loading:void 0),'
            '{dismissed:done}={};')
        result = run_renderer(patch_source(source), """
            prefs={};
            choose(1205,"executor");
            const first=send(resolveConfig("local"));
            machineLoading=true;
            const loading=composer("local").reason;
            source.serverUserConfigReceived=false;
            console.log(JSON.stringify([first,loading,composer("local").reason]));
        """)
        self.assertEqual(result[0], {"revision": 1, "planModel": 532, "executionModel": 1205})
        self.assertEqual(result[1], "Loading models")
        self.assertIn("Orchestrator Settings", result[2])

    def test_modern_live_and_cached_configs_preserve_blocked_roles(self):
        result = run_renderer(patch_source(NATIVE_PICKER + MODERN_REQUEST), """
            choose(525);
            const state=resolveConfig('conversation');
            revision=2;
            const normal=[state.config,send(state)];
            machineLoading=true;
            const loading=composer('conversation').reason;
            missingWorkspace=true;
            const workspace=composer('conversation').reason;

            source.serverUserConfigReceived=false;
            const cold=resolveConfig('conversation');
            function attempt(fn){try{return fn()}catch(error){return error.message}}
            const blocked=[cold.config===null,cold.getLiveConfig()===null,cold.orchestratorRequest===null];
            const reasons=[composer('conversation').reason,attempt(()=>send(cold)),
                           attempt(()=>send({config:cold.config})),attempt(feedback)];

            source.serverUserConfigReceived=true;prefs.orchestratorExecutorModel=1205;
            const resumed=send(resolveConfig('conversation'));
            settingsAvailable=false;
            const noBaseConfig=attempt(()=>send(resolveConfig('conversation')));
            console.log(JSON.stringify({normal,loading,workspace,blocked,reasons,resumed,noBaseConfig}));
        """)
        self.assertEqual(result["normal"], [
            {"revision": 1, "planModel": 525, "executionModel": 1202},
            {"revision": 2, "planModel": 525, "executionModel": 1202},
        ])
        self.assertEqual(result["loading"], "The models of this machine are still loading.")
        self.assertEqual(result["workspace"], "The selected project can't be found.")
        self.assertEqual(result["blocked"], [True, True, True])
        self.assertIn("Orchestrator Settings", result["reasons"][0])
        self.assertEqual(result["reasons"], [result["reasons"][0]] * 4)
        self.assertEqual(result["resumed"], {"revision": 2, "planModel": 525, "executionModel": 1205})
        self.assertEqual(result["noBaseConfig"], "No base config available")

    def test_per_conversation_executor_pick_and_dual_role_display(self):
        result = run_renderer(patch_source(NATIVE_PICKER + NATIVE_REQUEST), """
            // Start from Default global settings and pick only a per-conversation executor.
            prefs={};
            const initialTrigger=renderTrigger();
            const initialRow=renderOrchestratorRow();
            choose(1202,'executor');
            const execOnlyPick=current;
            const execOnlySend=send();
            const execOnlyTrigger=renderTrigger();
            const execOnlyMenu=PickerMenu(findSubmenuProps());

            // Now pick a planner too; executor stays pinned, and changing global settings does not hijack either.
            choose(525,'planner');
            const bothPick=current;
            prefs={orchestratorModel:532,orchestratorExecutorModel:1205};
            const bothSend=send();
            const bothTrigger=renderTrigger();
            const bothRowText=renderOrchestratorRow().children[0].children[1].children[0];

            // Picking the same model for both roles keeps only planModel in CascadeConfig.
            choose(525,'executor');
            const sameSend=send();

            // Switching to Default clears both overrides and restores server-managed defaults.
            choose('default');
            const resetPick=current;
            const resetSend=send();
            const resetTrigger=renderTrigger();
            console.log(JSON.stringify({
                initialTrigger,
                initialRowText: initialRow.children[0].children[1].children[0],
                execOnlyPick,
                execOnlySend,
                execOnlyTrigger,
                menuTitles: execOnlyMenu.children.slice(1).map(node=>node.props.title),
                menuSummaries: execOnlyMenu.children.slice(1).map(node=>node.children[0].children[1].children[0]),
                bothPick,
                bothSend,
                bothTrigger,
                bothRowText,
                sameSend,
                resetPick,
                resetSend,
                resetTrigger,
            }));
        """)
        self.assertEqual(result["initialTrigger"], {"label": "Orchestrator", "tooltipContent": "", "plannerLabel": "Default (Gemini Pro)"})
        self.assertEqual(result["initialRowText"], "Default (Gemini Pro)")
        self.assertEqual(result["execOnlyPick"], "0:1202")
        self.assertEqual(result["execOnlySend"], {"planModel": 532, "planExecuteConfig": {"executionModel": 1202}})
        self.assertEqual(result["execOnlyTrigger"], {
            "label": "Orchestrator",
            "tooltipContent": "Model 532 / Model 1202",
            "plannerLabel": "Model 532 / Model 1202",
        })
        self.assertEqual(result["menuTitles"], ["Orchestrator Model", "Executor Model"])
        self.assertEqual(result["menuSummaries"], ["Model 532", "Model 1202"])
        self.assertEqual(result["bothPick"], "525:1202")
        self.assertEqual(result["bothSend"], {"planModel": 525, "planExecuteConfig": {"executionModel": 1202}})
        self.assertEqual(result["bothTrigger"]["plannerLabel"], "Model 525 / Model 1202")
        self.assertEqual(result["bothRowText"], "Model 525 / Model 1202")
        self.assertEqual(result["sameSend"], {"planModel": 525})
        self.assertEqual(result["resetPick"], "default")
        self.assertEqual(result["resetSend"], {"planModel": 900})
        self.assertEqual(result["resetTrigger"], {"label": "Orchestrator", "tooltipContent": "", "plannerLabel": "Default (Gemini Pro)"})

    def test_explicit_executor_pin_survives_global_change_and_guards_missing_models(self):
        result = run_renderer(patch_source(NATIVE_PICKER + NATIVE_REQUEST), """
            function attempt(fn){try{return fn()}catch(error){return error.message}}
            // Explicitly picking the same executor as global Settings still pins it to this conversation.
            choose(1202,'executor');
            const pinned=current;
            // Even if global executor becomes unavailable, this conversation's valid executor can still send.
            prefs={orchestratorModel:532,orchestratorExecutorModel:9999};
            const validSend=send();
            // If this conversation's pinned executor is removed from the catalog, send is blocked and UI marks it Unavailable with no false checkmark.
            prefs={};
            catalog=catalog.filter(model=>model.value!==1202);
            const blocked=[attempt(send),attempt(feedback),composer('c1').reason];
            const triggerWhenMissing=renderTrigger();
            const missingMenuProps=findSubmenuProps();
            const missingRowText=renderOrchestratorRow().children[0].children[1].children[0];
            // Also check a missing global executor when no conversation override is set.
            current=0;
            prefs={orchestratorModel:0,orchestratorExecutorModel:9999};
            const missingGlobalTrigger=renderTrigger();
            console.log(JSON.stringify({
                pinned,
                validSend,
                blocked,
                triggerWhenMissing,
                missingRowText,
                missingExecSelected: missingMenuProps.agyLabRoles.executor.selected ?? null,
                missingExecSummary: missingMenuProps.agyLabRoles.executorSummary,
                missingGlobalTrigger,
            }));
        """)
        self.assertEqual(result["pinned"], "0:1202")
        self.assertEqual(result["validSend"], {"planModel": 532, "planExecuteConfig": {"executionModel": 1202}})
        for message in result["blocked"]:
            self.assertIn("Orchestrator Settings", message)
        self.assertEqual(result["triggerWhenMissing"]["plannerLabel"], "Model 532 / Unavailable")
        self.assertEqual(result["missingRowText"], "Model 532 / Unavailable")
        self.assertIsNone(result["missingExecSelected"])
        self.assertEqual(result["missingExecSummary"], "Unavailable")
        self.assertEqual(result["missingGlobalTrigger"]["plannerLabel"], "Model 532 / Unavailable")

    def test_default_selected_before_settings_change_stays_server_managed(self):
        result = run_renderer(patch_source(NATIVE_PICKER + NATIVE_REQUEST), """
            prefs={};
            choose('default');
            prefs={orchestratorModel:525,orchestratorExecutorModel:1202};
            console.log(JSON.stringify([current,send()]));
        """)
        self.assertEqual(result, ["default", {"planModel": 900}])

    def test_empty_catalog_keeps_pinned_or_configured_roles_visible_and_recoverable(self):
        result = run_renderer(patch_source(NATIVE_PICKER + NATIVE_REQUEST), """
            prefs={orchestratorExecutorModel:1202};
            catalog=[];
            const configured=renderTrigger().plannerLabel;
            current="525:1202";
            const pinned=renderTrigger().plannerLabel;
            const reason=composer('c1').reason;
            const menu=PickerMenu(findSubmenuProps());
            const disabled=menu.children.slice(1).map(row=>row.children[0].props.disabled);
            choose('default');
            console.log(JSON.stringify({configured,pinned,reason,disabled,reset:send()}));
        """)
        self.assertEqual(result["configured"], "Unavailable")
        self.assertEqual(result["pinned"], "Unavailable / Unavailable")
        self.assertIn("Orchestrator Settings", result["reason"])
        self.assertEqual(result["disabled"], [True, True])
        self.assertEqual(result["reset"], {"planModel": 900})

    def test_normal_picker_never_resolves_same_label_to_executor_slot(self):
        result = run_renderer(patch_source(NATIVE_PICKER + MODERN_REQUEST), """
            const google = {value: 532, modelId: 'gemini-plan', label: 'Gemini'};
            const ordinary = {value: 1202, modelId: 'agy-ext-abc', label: 'Coder'};
            const executor = {value: 1203, modelId: 'agy-ext--exec-abc', label: 'Coder'};
            const alias = {value: 0, label: 'Alias'};
            prefs = {orchestratorModel: 532, orchestratorExecutorModel: 1202};
            const cases = [[ordinary, executor], [executor, ordinary]].map(entries => {
                catalog = [google, ...entries, alias];
                const picked = sortedOptions(catalog, ['Gemini', 'Coder', 'Alias']);
                return [picked.map(o => o.value), resolveConfig('conversation').config.executionModel];
            });
            console.log(JSON.stringify(cases));
        """)
        self.assertEqual(result, [[[532, 1202, 0], 1203]] * 2)

    def test_orchestrator_executor_auto_maps_external_hidden_slot_only(self):
        scenario = """
            catalog = [
                {value: 525, modelId: 'gemini-exec', label: 'Gemini Exec'},
                {value: 532, modelId: 'gemini-plan', label: 'Gemini Plan'},
                {value: 1202, modelId: 'agy-ext-abc-high', label: 'GPT (High)'},
                {value: 1203, modelId: 'agy-ext--exec-abc-high', label: 'GPT (High)'},
                {value: 1205, modelId: 'agy-ext-same-high', label: 'Same (High)'},
            ];
            const provider = renderProvider();
            const visiblePlanners = provider.orchestratorPlanners.map(o => o.value);
            const visibleExecutors = provider.orchestratorExecutors.map(o => o.value);

            // Google planner + external executor -> maps executor to hidden 1203 while UI stays 1202.
            prefs = {orchestratorModel: 532, orchestratorExecutorModel: 1202};
            current = 0;
            const googlePlanExtExec = send();
            const triggerLabel = renderTrigger().plannerLabel;

            // External planner + Google executor -> keeps external planner on 1202 and Google executor on 525.
            prefs = {orchestratorModel: 1202, orchestratorExecutorModel: 525};
            const extPlanGoogleExec = send();

            // Let the native resolver collapse duplicate choices before mapping an actual handoff.
            prefs = {orchestratorModel: 1202, orchestratorExecutorModel: 1202};
            const extBoth = send();

            // A real handoff needs its execution slot. A duplicate choice never needs one.
            prefs = {orchestratorModel: 532, orchestratorExecutorModel: 1205};
            const noCompanion = config();
            prefs = {orchestratorModel: 1205, orchestratorExecutorModel: 1205};
            const sameWithoutCompanion = send();

            // Per-conversation pick stores regular 1202, sends hidden 1203.
            prefs = {};
            choose(1202, 'executor');
            const picked = current;
            const pickedSend = send();

            console.log(JSON.stringify({
                visiblePlanners, visibleExecutors, googlePlanExtExec, triggerLabel,
                extPlanGoogleExec, extBoth, noCompanion, sameWithoutCompanion, picked, pickedSend,
            }));
        """
        legacy = run_renderer(patch_source(NATIVE_PICKER + NATIVE_REQUEST), scenario)
        self.assertEqual(legacy["visiblePlanners"], [525, 532, 1202, 1205])
        self.assertEqual(legacy["visibleExecutors"], [525, 532, 1202, 1205])
        self.assertEqual(legacy["googlePlanExtExec"], {"planModel": 532, "planExecuteConfig": {"executionModel": 1203}})
        self.assertEqual(legacy["triggerLabel"], "Gemini Plan / GPT (High)")
        self.assertEqual(legacy["extPlanGoogleExec"], {"planModel": 1202, "planExecuteConfig": {"executionModel": 525}})
        self.assertEqual(legacy["extBoth"], {"planModel": 1202})
        self.assertIsNone(legacy["noCompanion"])
        self.assertEqual(legacy["sameWithoutCompanion"], {"planModel": 1205})
        self.assertEqual(legacy["picked"], "0:1202")
        self.assertEqual(legacy["pickedSend"], {"planModel": 532, "planExecuteConfig": {"executionModel": 1203}})

        modern = run_renderer(patch_source(NATIVE_PICKER + MODERN_REQUEST), """
            catalog = [
                {value: 525, modelId: 'gemini-exec', label: 'Gemini Exec'},
                {value: 532, modelId: 'gemini-plan', label: 'Gemini Plan'},
                {value: 1202, modelId: 'agy-ext-abc-high', label: 'GPT (High)'},
                {value: 1203, modelId: 'agy-ext--exec-abc-high', label: 'GPT (High)'},
            ];
            prefs = {orchestratorModel: 532, orchestratorExecutorModel: 1202};
            const state = resolveConfig('conversation');
            revision = 2;
            const mixed = [state.config, send(state)];
            prefs = {orchestratorModel: 1202, orchestratorExecutorModel: 1202};
            const same = resolveConfig('conversation');
            console.log(JSON.stringify([...mixed, same.config, send(same)]));
        """)
        self.assertEqual(modern, [
            {"revision": 1, "planModel": 532, "executionModel": 1203},
            {"revision": 2, "planModel": 532, "executionModel": 1203},
            {"revision": 2, "planModel": 1202},
            {"revision": 2, "planModel": 1202},
        ])

    def test_follow_planner_is_per_conversation_for_cached_and_live_sends(self):
        result = run_renderer(patch_source(NATIVE_PICKER + MODERN_REQUEST), """
            catalog = [
                {value: 532, modelId: 'gemini-plan', label: 'Gemini'},
                {value: 1202, modelId: 'agy-ext-worker-high', label: 'Worker'},
                {value: 1203, modelId: 'agy-ext--exec-worker-high', label: 'Worker',
                 tagDescription: 'agy-lab:planner:{"gemini-plan":786432,"agy-ext-large":800000}'},
                {value: 1204, modelId: 'agy-ext--exec-worker-high--ctx786432', label: 'Worker'},
                {value: 1205, modelId: 'agy-ext-large', label: 'Large'},
                {value: 1206, modelId: 'agy-ext--exec-worker-high--ctx800000', label: 'Worker'},
            ];
            prefs={orchestratorModel:532,orchestratorExecutorModel:1202};
            const first=resolveConfig('a');
            current='1205:1202';
            const second=resolveConfig('b');
            current='532:1202';
            const switched=resolveConfig('b');
            revision=2;
            const visible=renderProvider().orchestratorExecutors.map(item=>item.value);
            catalog=catalog.filter(item=>item.value!==1204);
            const missing=config('b');
            console.log(JSON.stringify([first.config.executionModel,second.config.executionModel,
              send(second).executionModel,send(first).executionModel,send(switched).executionModel,visible,missing]));
        """)
        self.assertEqual(result, [1204, 1206, 1206, 1204, 1204, [532, 1202, 1205], None])

    def test_unknown_selection_persistence_is_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "Unsupported runtime"):
            patch_source(NATIVE_PICKER)
