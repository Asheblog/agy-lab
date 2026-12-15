"""Keep the desktop Orchestrator picker and the config used to send in agreement."""

import re
from pathlib import Path


IDENT = r"[\w$]+"
# The protobuf namespace is minified differently per release (G in 2.37.0, H in 2.38.0).
UNSPECIFIED = rf"{IDENT}\.Model\.UNSPECIFIED"
ORCH_KEY = rf'(?:"orchestratorModel"|{IDENT}\.ORCHESTRATOR_MODEL)'
EXEC_KEY = rf'(?:"orchestratorExecutorModel"|{IDENT}\.ORCHESTRATOR_EXECUTOR_MODEL)'
ROLE_FILTER = (
    r'var d=new Set\(b==="orchestrator"\?c\.orchestrators:c\.executors\);'
    r'(return a\.filter\(f=>[^;{}]+?f\.modelId!==void 0)'
    rf'&&d\.has\(f\.modelId\.replace\({IDENT},""\)\)'
)

ROLE_MESSAGE = (
    "Orchestrator cannot use the selected models yet. Wait for settings to load, "
    "or reselect the planner and executor in this conversation or in Orchestrator Settings."
)


def replace_one(source, pattern, replacement, description, flags=0):
    patched, count = re.subn(pattern, replacement, source, flags=flags)
    if count != 1:
        raise RuntimeError(f"Unsupported runtime: expected one {description}, found {count}")
    return patched


def patch_picks(source):
    picks = re.findall(rf'(?<![\w$])({IDENT})={IDENT}\.orchestratorModelPicked\b', source)
    if len(picks) != 1:
        raise RuntimeError(f"Unsupported runtime: expected one Orchestrator pick action, found {len(picks)}")
    helpers = Path(__file__).with_name("orchestrator_picks.js").read_text(encoding="utf-8")
    # The host has finished selecting the app variant, but no window can send yet.
    source = replace_one(
        source,
        rf'(?<![\w$]){IDENT}\.features\.storageService&&!{IDENT}&&\((?P<store>{IDENT})\.dispatch\(',
        lambda m: (
            'if(window.nativeStorage){try{await agyLabRestorePicks('
            f'{m["store"]},{picks[0]},window.nativeStorage)'
            '}catch(error){agyLabPicksRestored=false;console.error("[AGY Lab] Could not restore Orchestrator models",error)}}'
            + m[0]
        ),
        "desktop storage startup",
    )
    return replace_one(
        source, r'(?<![\w$])function (?=[\w$]+\(a,b=!0,c\)\{var d=[\w$]+\(a,c\)\?\.modelId,'
        rf'f=[\w$]+\(\)\.settings\?\.isVisible\({ORCH_KEY}\))',
        lambda m: helpers + '\nlet agyLabPicksRestored=true;\n'
        + f'const agyLabRoleMessage="{ROLE_MESSAGE}";\n'
        + 'function agyLabCheckedConfig(config){if(config===null)throw Error(agyLabRoleMessage);return config}\n'
        + m[0],
        "Orchestrator request hook",
    )


def patch_role_provider(source):
    pref_match = re.search(rf'(?<![\w$])({IDENT})\(({ORCH_KEY}),b\)\?\?{UNSPECIFIED},h=', source)
    if not pref_match:
        raise RuntimeError("Unsupported runtime: missing Orchestrator settings hook")
    pref, plan_key = pref_match.groups()
    exec_key = ('"orchestratorExecutorModel"' if plan_key == '"orchestratorModel"'
                else plan_key.replace('.ORCHESTRATOR_MODEL', '.ORCHESTRATOR_EXECUTOR_MODEL'))

    source = replace_one(
        source,
        rf'(?<![\w$])(?P<exec>{IDENT})=\(0,(?P<react>{IDENT})\.useMemo\)\(\(\)=>(?P<gate>{IDENT})\?{IDENT}'
        rf'\((?P<props>{IDENT})\.modelOptions,"executor",(?P<roles>{IDENT})\):{IDENT},\[[^\]]+\]\),'
        rf'(?P<show>{IDENT})=(?P<modePrefix>!{IDENT}&&)?(?P<plan>{IDENT})\.length>0,'
        rf'(?P<defPlan>{IDENT})=\(0,(?P=react)\.useMemo\)\(\(\)=>(?P<pickDef>{IDENT})'
        rf'\((?P=plan),"orchestrator",(?P=roles)\),\[(?P=plan),(?P=roles)\]\),'
        rf'(?P<planIdx>{IDENT})=\(0,(?P=react)\.useMemo\)\(\(\)=>(?P=plan)\.length>0\?'
        rf'(?P<buildIdx>{IDENT})\((?P=plan),(?P<grouped>{IDENT})\):(?P<emptyMap>{IDENT}),'
        rf'\[(?P=plan),(?P=grouped)\]\)',
        lambda m: (
            m[0].replace(
                f'{m["show"]}={m["modePrefix"] or ""}{m["plan"]}.length>0,',
                f'agyLabPlanPref={pref}({plan_key},{m["gate"]}),'
                f'agyLabExecPref={pref}({exec_key},{m["gate"]}),'
                f'agyLabShowRoles={m["plan"]}.length>0||Boolean({m["gate"]}&&'
                f'({m["props"]}.orchestratorPick?.model||agyLabPlanPref||agyLabExecPref)),'
                f'{m["show"]}={m["modePrefix"] or ""}agyLabShowRoles,',
            )
            + f',agyLabDefExec=(0,{m["react"]}.useMemo)(()=>{m["pickDef"]}({m["exec"]},"executor",{m["roles"]}),[{m["exec"]},{m["roles"]}])'
            + f',agyLabExecIdx=(0,{m["react"]}.useMemo)(()=>{m["exec"]}.length>0?{m["buildIdx"]}({m["exec"]},{m["grouped"]}):{m["emptyMap"]},[{m["exec"]},{m["grouped"]}])'
        ),
        "Orchestrator provider executor memos",
    )
    return replace_one(
        source,
        rf'(?<![\w$])orchestratorDefaultPlanner:(?P<defPlan>{IDENT}),(?=(?:hasModelIcons:{IDENT},)?bestOfNConfig:|orchestratorPick:{IDENT}\.orchestratorPick,hasModelIcons:)',
        r'orchestratorDefaultPlanner:\g<defPlan>,agyLabShowRoles,orchestratorDefaultExecutor:agyLabDefExec,orchestratorExecutorIndex:agyLabExecIdx,',
        "Orchestrator provider executor context",
    )


def patch_role_state(source):
    return replace_one(
        source,
        rf'(?<![\w$])defaultPlanner:(?P<unspec>{UNSPECIFIED}),isSettingsCustom:!1,isServerDefault:!1,'
        rf'planner:(?P=unspec),setOverride:void 0\}};\s*'
        rf'(?P<gate>function (?P<gateFn>{IDENT})\([^)]+\)\{{[^}}]+\}}\s*'
        rf'function {IDENT}\(a,b,c,d,f\)\{{b=(?P=gateFn)\(b\?c:void 0\);'
        rf'var g=(?P<pref>{IDENT})\({ORCH_KEY},b\)\?\?(?P=unspec),'
        rf'h=(?P=pref)\({EXEC_KEY},b)&&f&&d\.length>0(?P<tail>\)\?\?(?P=unspec);'
        rf'if\(!b\|\|!c\)return {IDENT};)'
        rf'b=(?P<eligible>{IDENT})\(g,a\);d=f\?(?P=eligible)\(h,d\):(?P=unspec);'
        rf'd=b!==(?P=unspec)\|\|d!==(?P=unspec);'
        rf'h=f&&c\.model==="default";a=c\.model==="default"\?(?P=unspec):(?P=eligible)\(c\.model,a\);'
        rf'f=f&&\(h\|\|a===(?P=unspec)&&!d\);'
        rf'return\{{defaultPlanner:b,isSettingsCustom:d,isServerDefault:f,'
        rf'planner:f\?(?P=unspec):a!==(?P=unspec)\?\s*a:b,setOverride:c\.select\}}\}}',
        lambda m: (
            f'defaultPlanner:{m["unspec"]},defaultExecutor:{m["unspec"]},'
            f'isSettingsCustom:!1,isServerDefault:!1,planner:{m["unspec"]},executor:{m["unspec"]},setOverride:void 0}};'
            f'{m["gate"]}{m["tail"]}'
            'const agyPick=agyLabParsePick(c.model);'
            f'const agySetP={m["eligible"]}(g,a),agySetE={m["eligible"]}(h,d);'
            f'const agySetCustom=agySetP!=={m["unspec"]}||(f&&agySetE!=={m["unspec"]});'
            f'const agyWantP=agyPick.isDefault?{m["unspec"]}:(agyPick.planner||g);'
            f'const agyWantE=agyPick.isDefault?{m["unspec"]}:(agyPick.executor||h);'
            f'const agyValidP=agyWantP?{m["eligible"]}(agyWantP,a):{m["unspec"]};'
            f'const agyValidE=agyWantE?{m["eligible"]}(agyWantE,d):{m["unspec"]};'
            f'const agySrvDef=f&&(agyPick.isDefault||(!agyWantP&&!agyWantE));'
            f'return{{defaultPlanner:agySetP,defaultExecutor:agySetE,isSettingsCustom:agySetCustom,'
            f'isServerDefault:agySrvDef,'
            f'planner:agySrvDef?{m["unspec"]}:agyWantP&&!agyValidP?-1:agyValidP,'
            f'executor:agySrvDef?{m["unspec"]}:agyWantE&&!agyValidE?-1:agyValidE,'
            'setOverride:c.select}}'
        ),
        "Orchestrator UI role state hook",
    )


def patch_picker_menu(source):
    def inject_roles(m):
        # The 2.35 picker has no telemetry or display options. Reuse each host's own
        # component signature and run its hooks before branching to the two role menus.
        head = m["head"]
        track = re.search(rf'var ({IDENT})={IDENT}=>\{{if\(', head) if m["veKey"] else None
        if m["veKey"] and not track:
            raise RuntimeError("Unsupported runtime: missing Orchestrator pick tracking")
        return (
            f'{m["signature"]},agyLabRoles}})=>{{{head}'
            f'if(agyLabRoles)return agyLabRenderRoleMenu({{React:{m["react"]},Sub:{m["sub"]},'
            f'Trigger:{m["trig"]},Popup:{m["pop"]},Item:{m["item"]},Sep:{m["sep"]},Picker:{m["slc"]},'
            f'closeMenu:{m["close"]},track:{track[1] if track else "undefined"},rows:{m["rows"]},index:{m["idx"]},'
            f'selected:{m["sel"]},defaultModelOption:{m["defOpt"] or "undefined"},onPick:{m["onPick"]},'
            f'defaultOption:{m["defChoice"]},collisionBoundary:{m["bound"]},'
            f'hideThinkingEffort:{m["hide"] or "false"},veKey:{m["veKey"] or "undefined"},roles:agyLabRoles}});'
            f'{m["ret"]}'
        )

    return replace_one(
        source,
        rf'(?<![\w$])(?P<signature>var (?P<slc>{IDENT})=\(\{{rows:(?P<rows>{IDENT}),index:(?P<idx>{IDENT}),'
        rf'selected:(?P<sel>{IDENT}),(?:defaultModelOption:(?P<defOpt>{IDENT}),)?onPick:(?P<onPick>{IDENT}),'
        rf'defaultOption:(?P<defChoice>{IDENT}),submenuCollisionBoundary:(?P<bound>{IDENT})'
        rf'(?:,hideThinkingEffort:(?P<hide>{IDENT})=!1,veKey:(?P<veKey>{IDENT}))?)\}}\)=>\{{'
        rf'(?P<head>var (?P<close>{IDENT})={IDENT}\(\).{{0,1000}}?)'
        rf'(?P<ret>return (?P<react>{IDENT})\.createElement\((?P=react)\.Fragment,null,(?P=defChoice)&&'
        rf'(?P=react)\.createElement\((?P=react)\.Fragment,null,'
        rf'(?P=react)\.createElement\((?P<item>{IDENT}),\{{"data-testid":"orchestrator-picker-default",.{{0,1200}}?'
        rf'(?P=rows)\.length>0&&(?P=react)\.createElement\((?P<sep>{IDENT}),null\)\),{IDENT}\.map\(.{{0,2800}}?'
        rf'return (?P=react)\.createElement\((?P<sub>{IDENT}),\s*\{{key:[^}}]+,title:[^}}]+\}},'
        rf'(?P=react)\.createElement\((?P<trig>{IDENT}),\s*\{{selected:[^,]+,"data-testid":"orchestrator-picker-row",'
        rf'"data-model-base":[^,]+,.{{0,1200}}?\),(?P=react)\.createElement\((?P<pop>{IDENT}),\s*'
        rf'\{{side:"right",\s*align:"start",collisionBoundary:(?P=bound),className:"min-w-40"\}})',
        inject_roles,
        "Orchestrator dual-role picker menu",
        flags=re.S,
    )


def role_menu_condition(match):
    original = f'{match["plan"]}.length>0'
    if match["mid"].count(original) != 1:
        raise RuntimeError("Unsupported runtime: missing role menu visibility condition")
    return match["mid"].replace(original, 'agyLabShowRoles')


def patch_trigger_button(source):
    return replace_one(
        source,
        rf'(?<![\w$])orchestratorPlanners:(?P<plan>{IDENT}),'
        rf'orchestratorExecutors:(?P<exec>{IDENT}),orchestratorPlannerIndex:(?P<planIdx>{IDENT}),'
        rf'orchestratorDefaultPlanner:(?P<defPlan>{IDENT}),orchestratorPick:(?P<pick>{IDENT}),'
        rf'contextWindow:(?P<mid>{IDENT}(?:,[^{{}};]{{0,250}})?\}}={IDENT}\(\),[^;]{{0,450}}?)'
        rf'\{{isServerDefault:(?P<isDef>{IDENT}),planner:(?P<curPlan>{IDENT})\}}'
        rf'(?P<between>={IDENT}\((?P=plan),.{{0,2200}}?)'
        rf'\((?P<label>{IDENT})="Orchestrator",\s*(?P<pair>{IDENT})=\s*(?P=isDef)\?"Default \(Gemini Pro\)":'
        rf'\((?P=pair)=(?P=plan)\.find\({IDENT}=>{IDENT}\.value===(?P=curPlan)\)\?\?(?P=defPlan)\)\?'
        rf'(?P<fmt>{IDENT})\((?P=pair),(?P=planIdx)(?:,(?P<hide>{IDENT}))?\):""\)'
        rf'(?P<after>:.{{0,400}}?return\{{label:(?P=label),tooltipContent:(?P<tip>{IDENT}),[^}}]+\}}\}},\[[^\]]+)(?=\]\))',
        lambda m: (
            f'orchestratorPlanners:{m["plan"]},'
            f'orchestratorExecutors:{m["exec"]},orchestratorPlannerIndex:{m["planIdx"]},'
            f'orchestratorDefaultPlanner:{m["defPlan"]},orchestratorExecutorIndex:agyLabExecIdx,'
            f'orchestratorDefaultExecutor:agyLabDefExec,orchestratorPick:{m["pick"]},'
            f'agyLabShowRoles,contextWindow:{role_menu_condition(m)}'
            f'{{isServerDefault:{m["isDef"]},planner:{m["curPlan"]},executor:agyLabExec}}'
            f'{m["between"]}'
            f'({m["label"]}="Orchestrator",{m["pair"]}={m["isDef"]}?"Default (Gemini Pro)":'
            f'agyLabOrchestratorLabel('
            f'agyLabFormatOption({m["plan"]},{m["curPlan"]},{m["defPlan"]},{m["fmt"]},{m["planIdx"]},{m["hide"] or "false"}),'
            f'agyLabFormatOption({m["exec"]},agyLabExec,agyLabDefExec,{m["fmt"]},agyLabExecIdx,{m["hide"] or "false"})),'
            f'{m["isDef"]}||!{m["pair"]}||({m["tip"]}={m["pair"]}))'
            f'{m["after"]},{m["exec"]},agyLabExecIdx,agyLabDefExec,agyLabExec'
        ),
        "Orchestrator trigger button label",
        flags=re.S,
    )


def _build_orchestrator_row_replacement(m, exec_var, pick_var):
    original = m[0]
    row_label = m["rowLabel"]
    fallback = m["localized"] or m["fallback"]
    is_def = m["isDef"]
    plan = m["plan"]
    cur_plan = m["curPlan"]
    def_plan_opt = m["defPlanOpt"]
    plan_opt = m["planOpt"]
    fmt = m["fmt"]
    plan_idx = m["planIdx"]
    hide = m["hide"] or "false"
    on_def = m["onDef"]
    set_ov = m["setOv"]
    select_model = m["selectModel"]
    kept = m["kept"]
    active = m["active"]
    opt = m["opt"]
    plan_opt_start = original.index(f'{plan_opt}={is_def}?void 0:')
    setup = original[:plan_opt_start]
    return (
        f'{setup}'
        f'{plan_opt}={is_def}||{cur_plan}<0?void 0:{plan}.find(agyItem=>agyItem.value==={cur_plan})??{def_plan_opt};'
        f'let agyDefExecOpt={exec_var}.find(agyItem=>agyItem.value===agyLabDefExec)??agyLabDefExecOpt,'
        f'agyExecOpt={is_def}||agyLabExec<0?void 0:{exec_var}.find(agyItem=>agyItem.value===agyLabExec)??agyDefExecOpt,'
        f'agyPlanText={cur_plan}<0?"Unavailable":{plan_opt}?{fmt}({plan_opt},{plan_idx},{hide}):"",'
        f'agyExecText=agyLabExec<0?"Unavailable":agyExecOpt?{fmt}(agyExecOpt,agyLabExecIdx,{hide}):"";'
        f'{row_label}={is_def}?"Default (Gemini Pro)":'
        f'agyLabOrchestratorLabel(agyPlanText,agyExecText)||{fallback};'
        f'{on_def}=()=>{{{set_ov}("default");{select_model}({kept})}};'
        f'{m["jsx"]}min-w-56 max-w-80{m["slcOpen"]}'
        f'onPick:{opt}=>{{{set_ov}(agyLabPickRole({pick_var}?.model,"planner",{opt}.value));{select_model}({kept})}},'
        f'agyLabRoles:{{isDefault:{is_def},plannerSummary:{is_def}?"Default":agyPlanText,'
        f'executorSummary:{is_def}?"Default":agyExecText,'
        f'executor:{exec_var}.length>0||agyLabExec<0?{{rows:agyLabExecRows,index:agyLabExecIdx,'
        f'selected:{active}?agyExecOpt:void 0,defaultModelOption:agyDefExecOpt,'
        f'onPick:{opt}=>{{{set_ov}(agyLabPickRole({pick_var}?.model,"executor",{opt}.value));{select_model}({kept})}}'
        f'}}:void 0}},'
        f'{m["slcTail"]}'
    )


def patch_orchestrator_row(source):
    row_vars = {}

    def replace_state(m):
        row_vars["exec"] = m["exec"]
        row_vars["pick"] = m["pick"]
        return (
            f'orchestratorPlanners:{m["plan"]},'
            f'orchestratorExecutors:{m["exec"]},orchestratorPlannerIndex:{m["planIdx"]},'
            f'orchestratorDefaultPlanner:{m["defPlan"]},orchestratorExecutorIndex:agyLabExecIdx,'
            f'orchestratorDefaultExecutor:agyLabDefExecOpt,orchestratorPick:{m["pick"]},'
            f'agyLabShowRoles,{role_menu_condition(m)}'
            f'{{defaultPlanner:{m["setPlan"]},defaultExecutor:agyLabDefExec,isSettingsCustom:{m["custom"]},'
            f'isServerDefault:{m["isDef"]},planner:{m["curPlan"]},executor:agyLabExec,setOverride:{m["setOv"]}}}'
            f'{m["hook"]},{m["rows"]}=(0,{m["react"]}.useMemo)(()=>{m["isOrch"]}?{m["buildRows"]}'
            f'({m["plan"]},{m["planIdx"]}):[],[{m["isOrch"]},{m["plan"]},{m["planIdx"]}]),'
            f'agyLabExecRows=(0,{m["react"]}.useMemo)(()=>{m["isOrch"]}?{m["buildRows"]}'
            f'({m["exec"]},agyLabExecIdx):[],[{m["isOrch"]},{m["exec"]},agyLabExecIdx])'
        )

    source = replace_one(
        source,
        rf'(?<![\w$])orchestratorPlanners:(?P<plan>{IDENT}),'
        rf'orchestratorExecutors:(?P<exec>{IDENT}),orchestratorPlannerIndex:(?P<planIdx>{IDENT}),'
        rf'orchestratorDefaultPlanner:(?P<defPlan>{IDENT}),orchestratorPick:(?P<pick>{IDENT}),'
        rf'(?P<mid>(?:hasModelIcons:{IDENT},)?contextWindow:{IDENT}\}}={IDENT}\(\),[^;]{{0,450}}?)'
        rf'\{{defaultPlanner:(?P<setPlan>{IDENT}),isSettingsCustom:(?P<custom>{IDENT}),'
        rf'isServerDefault:(?P<isDef>{IDENT}),planner:(?P<curPlan>{IDENT}),setOverride:(?P<setOv>{IDENT})\}}'
        rf'(?P<hook>={IDENT}\((?P=plan),(?P<isOrch>{IDENT}),(?P=pick),(?P=exec),{IDENT}\)),'
        rf'(?P<rows>{IDENT})=\(0,(?P<react>{IDENT})\.useMemo\)\(\(\)=>(?P=isOrch)\?(?P<buildRows>{IDENT})'
        rf'\((?P=plan),(?P=planIdx)\):\[\],\[(?P=isOrch),(?P=plan),(?P=planIdx)\]\)',
        replace_state,
        "Orchestrator menu row state",
        flags=re.S,
    )
    return replace_one(
        source,
        rf'let (?:{IDENT}={IDENT}\.keptRow,)?(?P<defPlanOpt>{IDENT})=(?P<plan>{IDENT})'
        rf'\.find\({IDENT}=>\s*{IDENT}\.value==={IDENT}\)\?\?(?P<defPlan>{IDENT});'
        rf'(?P<planOpt>{IDENT})=(?P<isDef>{IDENT})\?void 0:(?P=plan)\.find\({IDENT}=>\s*{IDENT}\.value===(?P<curPlan>{IDENT})\)\?\?(?P=defPlanOpt);'
        rf'(?P<rowLabel>{IDENT})=(?:(?P<localized>chrome\.i18n\.getMessage\("\d+"\));(?P=rowLabel)=)?'
        rf'(?P=isDef)\?"Default \(Gemini Pro\)":(?P=planOpt)\?'
        rf'(?P<fmt>{IDENT})\((?P=planOpt),(?P<planIdx>{IDENT})(?:,(?P<hide>{IDENT}))?\):'
        rf'(?P<fallback>(?(localized)(?P=rowLabel)|"The Orchestrator\x27s own planner"));'
        rf'(?P<onDef>{IDENT})=\(\)=>\{{\s*(?P<setOv>{IDENT})\({IDENT}\?"default":{UNSPECIFIED}\);(?P<selectModel>{IDENT})\((?P<kept>{IDENT})\)\}};'
        rf'(?P<jsx>return {IDENT}\.createElement\({IDENT},\{{title:"Orchestrator"\}},.{{0,2200}}?'
        rf'\{{"data-testid":"model-selector-orchestrator-model",.{{0,1200}}?\)\),\s*'
        rf'{IDENT}\.createElement\({IDENT},\{{side:"right",align:"start",className:")min-w-56(?P<slcOpen>"\}},'
        rf'\s*{IDENT}\.createElement\({IDENT},\s*\{{rows:{IDENT},\s*index:(?P=planIdx),selected:(?P<active>{IDENT})\?\s*(?P=planOpt):void 0,'
        rf'defaultOption:(?P<coord>{IDENT})\?\{{selected:(?P=active)&&(?P=isDef),onPick:(?P=onDef)\}}:void 0,'
        rf'(?:defaultModelOption:(?P=defPlanOpt),)?)'
        rf'onPick:(?P<opt>{IDENT})=>\{{(?P=opt)=(?P=opt)\.value;(?P=setOv)\('
        rf'\({IDENT}\?{IDENT}&&(?P=opt)===(?P=defPlanOpt)\?\.value:(?P=opt)===(?P=defPlanOpt)\?\.value\)'
        rf'\?{UNSPECIFIED}:(?P=opt)\);(?P=selectModel)\((?P=kept)\)\}},'
        rf'(?P<slcTail>submenuCollisionBoundary:"viewport"(?:,hideThinkingEffort:(?P=hide),veKey:"v211")?)(?=\}}\))',
        lambda m: _build_orchestrator_row_replacement(m, row_vars["exec"], row_vars["pick"]),
        "Orchestrator menu row dual submenu",
        flags=re.S,
    )


def patch_role_resolution(source):
    # A preference of zero is meaningful only after the first userConfig snapshot.
    legacy_provider = r'case "orchestratorModel":return a\.rootProvider\.getState\(\)\.userConfig'
    if re.search(legacy_provider, source):
        source = replace_one(
            source, legacy_provider,
            r'case "agyLabRoleSettingsReady":return a.serverUserConfigReceived;\g<0>',
            "Orchestrator settings provider",
        )
    else:
        source = replace_one(
            source,
            rf'getPrefValue:(?P<key>{IDENT})=>\{{(?=var (?P<entry>{IDENT})={IDENT}\.get\((?P=key)\);'
            rf'(?:if\((?P=entry)\)return {IDENT}\.read\((?P=entry)\);switch\((?P=key)\)\{{'
            rf'|(?P=entry)\?(?P=key)={IDENT}\.read\((?P=entry)\):\((?P=entry)={IDENT}\?\.get\((?P=key)\)))',
            r'\g<0>if(\g<key>==="agyLabRoleSettingsReady")return a.serverUserConfigReceived;',
            "Orchestrator settings provider",
        )
    source = replace_one(
        source, rf'q=(?P<pref>{IDENT})\({EXEC_KEY},m\)\?\?(?P<unspecified>{UNSPECIFIED}),r=',
        r'q=\g<pref>("orchestratorExecutorModel",m)??\g<unspecified>,'
        r'agyReady=\g<pref>("agyLabRoleSettingsReady",m),r=', "Orchestrator settings subscription",
    )
    # null means custom roles cannot be sent. undefined remains the host's ordinary
    # single-model / server-managed case. Keep the host's eligibility and mode gates.
    source = replace_one(
        source,
        rf'if\(n==="default"\)var x=\{{planner:(?P<unspec>{UNSPECIFIED}),executor:(?P=unspec),'
        rf'defaultPlanner:(?P<plan>{IDENT}),defaultExecutor:(?P<exec>{IDENT})\}};'
        rf'else x=(?P<eligible>{IDENT})\(n,y\),x=\{{planner:x!==(?P=unspec)'
        rf'\?x:(?P=eligible)\(p,y\),executor:(?P=eligible)\(q,z\),defaultPlanner:(?P=plan),defaultExecutor:(?P=exec)\}}'
        rf'\}}x=(?P<pair>{IDENT})\(d,x\)',
        lambda m: (
            'var agyPick=agyLabParsePick(n);'
            'if(!agyPick.isDefault){'
            'if(!agyReady||(!agyLabPicksRestored&&!n))return null;'
            'const agyPlanner=agyPick.planner||p,agyExecutor=agyPick.executor||q;'
            f'if((agyPlanner&&!{m["eligible"]}(agyPlanner,y))||(agyExecutor&&!{m["eligible"]}(agyExecutor,z)))return null;'
            '}'
            f'if(agyPick.isDefault)var x={{planner:{m["unspec"]},executor:{m["unspec"]},'
            f'defaultPlanner:{m["plan"]},defaultExecutor:{m["exec"]}}};'
            f'else{{let agyP={m["eligible"]}(agyPick.planner,y),agyE={m["eligible"]}(agyPick.executor,z),'
            f'agyExec=agyE!=={m["unspec"]}?agyE:{m["eligible"]}(q,z);'
            f'x={{planner:agyP!=={m["unspec"]}?agyP:{m["eligible"]}(p,y),'
            f'executor:agyExec,defaultPlanner:{m["plan"]},defaultExecutor:{m["exec"]}}}}}'
            f'}}x={m["pair"]}(d,x);'
            'if(!agyPick.isDefault&&x){x=agyLabExecutionPair(x,r);if(x===null)return null;}'
            'if(!agyPick.isDefault&&!x&&(agyPick.planner||agyPick.executor||p||q))return null'
        ),
        "Orchestrator role resolution",
    )
    source = replace_one(
        source,
        rf'(\[m,d,r,n,p,q,{IDENT})\]\);var (?P<pv>{IDENT})=b\?\.planModel,(?P<ev>{IDENT})=b\?\.executionModel;return\s*'
        rf'(?P<memo>\(0,{IDENT}\.useMemo\)\(\(\)=>[^;]+?,\[(?P=pv),(?P=ev)\]\))\}}',
        r'\1,agyReady]);var \g<pv>=b?.planModel,\g<ev>=b?.executionModel;const agyRoles=\g<memo>;return b===null?null:agyRoles}',
        "Orchestrator resolved pair",
        flags=re.S,
    )
    return patch_request_config(source)


def patch_request_config(source):
    legacy_cfg = rf'(\(\)=>\{{\s*)(if\({IDENT}\)return {IDENT}\({IDENT}\.CascadeConfigSchema,\{{plannerConfig:)'
    if re.search(legacy_cfg, source):
        return replace_one(source, legacy_cfg, r'\1if(l===null)return null;\2', "Orchestrator request config")

    # 2.39+ builds the cached and live config separately; both must preserve the blocked state.
    modern_cfg = (
        rf'(?P<memo>\(0,{IDENT}\.useMemo\)\(\(\)=>\{{\s*)'
        rf'(?P<mbody>if\({IDENT}\)return {IDENT}\([^)]+?,(?P<roles>{IDENT})\)\}},\['
        rf'[^\]]+?\]\),(?P<cbVar>{IDENT})=\(0,{IDENT}\.useCallback\)\(\(\)=>\{{\s*)'
        rf'(?P<cbody>if\({IDENT}&&{IDENT}\)\{{[^}}]+?{IDENT}\([^)]+?,(?P=roles)\)\}}\}},'
        rf'\[[^\]]+?\]\),{IDENT}={IDENT}\?(?P=roles):void 0;return\(0,{IDENT}\.useMemo\)\(\(\)=>\(\{{config:{IDENT},orchestratorRequest:{IDENT},getLiveConfig:(?P=cbVar)\}}\))'
    )
    return replace_one(
        source, modern_cfg,
        r'\g<memo>if(\g<roles>===null)return null;\g<mbody>if(\g<roles>===null)return null;\g<cbody>',
        "Orchestrator request config", flags=re.S,
    )


def patch_sends(source):
    source = replace_one(
        source, rf'if\(!(?P<cfg>{IDENT})\)throw Error\("No base config available"\)',
        r'agyLabCheckedConfig(\g<cfg>);\g<0>', "composer send",
    )
    artifact_fallback = (rf'\(\)=>(?P<config>{IDENT})\|\|(?P<proto>{IDENT}\({IDENT}\.CascadeConfigSchema,'
                         rf'\{{plannerConfig:{IDENT}\({IDENT}\.CascadePlannerConfigSchema,\{{planModel:{IDENT}\.Model\.PLACEHOLDER_M7)')
    if re.search(r'CascadePlannerConfigSchema,\{planModel:[\w$]+\.Model\.PLACEHOLDER_M7', source):
        source = replace_one(
            source, artifact_fallback,
            lambda m: f'()=>agyLabCheckedConfig({m["config"]})||{m["proto"]}', "artifact feedback send",
        )
    # 2.39+ computes the missing-workspace reason separately from the final disabled reason.
    config_prefix = (rf'(?<![\w$])(?P<config>{IDENT})={IDENT}\({IDENT},\s*\{{orchestratorModels:{IDENT},'
                     rf'fallbackConversationId:[^}}]+\}}\)')
    legacy_reason = (config_prefix + rf'[^;]{{0,850}}?,\s*{IDENT}='
                     rf'(?=(?:![^;]{{1,210}}?\?void 0:|{IDENT}\?)`The selected )')
    modern_reason = (config_prefix + rf'.{{0,2000}}?,\s*{IDENT}='
                     rf'(?={IDENT}\?(?:{IDENT}|"[^"]+"):\s*[^\n;]{{0,220}}"The models of this machine are still loading\.")')
    # 2.41 localizes the loading reason before combining it with workspace restrictions.
    localized_reason = (config_prefix + rf'.{{0,1700}}?,(?P<loading>{IDENT})=chrome\.i18n\.getMessage\("\d+"\),'
                        rf'[^;]{{0,480}}?,\s*{IDENT}=(?={IDENT}\?{IDENT}:{IDENT}\?{IDENT}:{IDENT}\?\?{IDENT}'
                        rf'\?\?\({IDENT}\?(?P=loading):void 0\),\{{dismissed:)')
    pattern = legacy_reason if re.search(legacy_reason, source) else modern_reason
    if not re.search(pattern, source, re.S):
        pattern = localized_reason
    return replace_one(
        source, pattern, r'\g<0>\g<config>===null?agyLabRoleMessage:', "composer disabled reason", flags=re.S,
    )


def patch_source(source):
    # The host resolves sorted groups by label. Same-label executor companions must
    # stay in the ID catalogue for sends, but never overwrite a regular picker entry.
    source = replace_one(
        source,
        rf'(a\.forEach\(d=>\{{var f={IDENT}\(d\);f&&)(c\.set\(d\.label,f\)\}}\);return b\.map\()',
        r'\1!agyLabIsExecutorCompanion(f)&&\2', "model sort label index",
    )
    source = replace_one(
        source, ROLE_FILTER, r'\1&&!agyLabIsExecutorCompanion(f)', "Orchestrator role filter",
    )
    source = patch_picks(source)
    source = patch_role_provider(source)
    source = patch_role_state(source)
    source = patch_picker_menu(source)
    source = patch_trigger_button(source)
    source = patch_orchestrator_row(source)
    source = patch_role_resolution(source)
    return patch_sends(source)
