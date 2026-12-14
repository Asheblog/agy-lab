// Adapt Powertools Overview so Google subscription, ChatGPT subscription, and third-party
// external models are cleanly separated instead of lumped into Google's weekly quota window.
import path from 'node:path';

function patchOverviewPanels(src, replaceOnce) {
  // A remote call belongs to no known local login. Keep explicit choices but
  // don't automatically filter these rows away when an account is active.
  src = replaceOnce(src,
    'const autoAccountFilter=(!isRemoteSsh&&!defaultAllAccounts&&showAccountFilter&&hasActiveRows&&activeEmail)',
    "const autoAccountFilter=(!isRemoteSsh&&!defaultAllAccounts&&showAccountFilter&&hasActiveRows&&activeEmail&&!dashboard?.devices?.some(d=>d.kind==='ssh'))",
    'include SSH usage unless an account was explicitly selected');
  const activeRows = "const hasActiveRows=Boolean(activeEmail&&raw.some(r=>String(r?.accountEmail||'').trim().toLowerCase()===activeEmail)";
  src = replaceOnce(src, activeRows + ');', activeRows + '&&!raw.some(r=>r?.isSshPeer));',
    'keep SSH usage visible in the request table and on refresh');
  src = replaceOnce(
    src,
    `      const baseScopedRequests=useMemo(()=>!dashboard||(effectiveAccountFilter==='all'&&effectiveDeviceFilter==='all')?allRequests:allRequests.filter(r=>{
        const reqEmail=String(r?.accountEmail||'').trim().toLowerCase();
        const accountOk=effectiveAccountFilter==='all'||(effectiveAccountFilter==='__unattributed__'?!reqEmail:reqEmail===effectiveAccountFilter);
        const deviceOk=effectiveDeviceFilter==='all'||r?.deviceId===effectiveDeviceFilter;
        return accountOk&&deviceOk;
      }),[allRequests,effectiveAccountFilter,effectiveDeviceFilter]);`,
    `      const labModelSource=model=>{
        const raw=String(model||'').trim();
        if(!raw)return 'google';
        if(/·\\s*ChatGPT(?:\\s*(?:订阅|Subscription))?/i.test(raw))return 'chatgpt';
        if(/^(?:agy-ext-|MODEL_PLACEHOLDER_)|·/i.test(raw))return 'external';
        return 'google';
      };
      const hasChatgptReqs=Boolean(globalThis.__agyLabManaged&&allRequests.some(r=>labModelSource(r?.model)==='chatgpt'));
      const hasExternalReqs=Boolean(globalThis.__agyLabManaged&&allRequests.some(r=>labModelSource(r?.model)==='external'));
      const showLabSourceFilter=hasChatgptReqs||hasExternalReqs;
      const labSourceItems=showLabSourceFilter?[
        ['google',text('Google 订阅','Google')],
        ...(hasChatgptReqs?[['chatgpt',text('ChatGPT 订阅','ChatGPT')]]:[]),
        ...(hasExternalReqs?[['external',text('外接模型','External')]]:[]),
        ['all',text('全部','All')]
      ]:[];
      const sshOnly=effectiveDeviceFilter==='ssh';
      const defaultLabSource=preset==='weeklyQuota'&&!sshOnly?'google':'all';
      const rawLabSourceFilter=viewState.userPickedLabSource?(viewState.labSourceFilter||'google'):defaultLabSource;
      const validLabSource=labSourceItems.some(([id])=>id===rawLabSourceFilter);
      const selectedLabSource=validLabSource?rawLabSourceFilter:defaultLabSource;
      const effectiveLabSourceFilter=showLabSourceFilter?selectedLabSource:'all';
      const setLabSourceFilter=next=>updateViewState({labSourceFilter:next,userPickedLabSource:true,modelFilter:null});
      const baseScopedRequests=useMemo(()=>allRequests.filter(r=>{
        const deviceOk=effectiveDeviceFilter==='all'||r?.deviceId===effectiveDeviceFilter;
        if(!deviceOk)return false;
        const srcKind=labModelSource(r?.model);
        if(effectiveLabSourceFilter==='chatgpt'||effectiveLabSourceFilter==='external')return srcKind===effectiveLabSourceFilter;
        const reqEmail=String(r?.accountEmail||'').trim().toLowerCase();
        const accountOk=effectiveAccountFilter==='all'||(effectiveAccountFilter==='__unattributed__'?!reqEmail:reqEmail===effectiveAccountFilter);
        if(!accountOk)return false;
        return effectiveLabSourceFilter==='all'||srcKind===effectiveLabSourceFilter;
      }),[allRequests,effectiveDeviceFilter,effectiveAccountFilter,effectiveLabSourceFilter]);`,
    'native-panels.js Overview labSourceFilter scoping',
  );
  src = replaceOnce(
    src,
    `      const rangeEmail=effectiveAccountFilter==='all'?(preset==='weeklyQuota'?activeEmail:''):(effectiveAccountFilter==='__unattributed__'?'':effectiveAccountFilter);
      const range=dashboard?D.dateRange(preset,now,{start,end,oldestTimestamp,account:env.account?.(),estimates:env.estimates?.(),accounts:env.accounts?.(),quotaSamples:dashboard?.quotaSamples,email:rangeEmail,filterByEmail:effectiveAccountFilter!=='all',activeEmail,fetchedAtMs:env.accountFetchedAt?.()}):null;`,
    `      const rangeEmail=effectiveAccountFilter==='all'?(preset==='weeklyQuota'?activeEmail:''):(effectiveAccountFilter==='__unattributed__'?'':effectiveAccountFilter);
      const rawRange=dashboard?D.dateRange(preset,now,{start,end,oldestTimestamp,account:env.account?.(),estimates:env.estimates?.(),accounts:env.accounts?.(),quotaSamples:dashboard?.quotaSamples,email:rangeEmail,filterByEmail:effectiveAccountFilter!=='all',activeEmail,fetchedAtMs:env.accountFetchedAt?.()}):null;
      const labActiveChatgpt=globalThis.__agyLabManaged?(env.labQuota?.()?.chatgpt?.accounts?.find(a=>a?.active)||env.codexQuota?.()||null):null;
      R.useEffect?.(()=>{
        if(globalThis.__agyLabManaged&&!isRemoteSsh&&!sshOnly&&effectiveLabSourceFilter==='chatgpt'&&!labActiveChatgpt){
          void env.refreshLabQuota?.(false);
        }
      },[isRemoteSsh,sshOnly,effectiveLabSourceFilter,Boolean(labActiveChatgpt)]);
      const range=(()=>{
        if(!rawRange||preset!=='weeklyQuota')return rawRange;
        if(sshOnly)return {start:now-7*864e5,end:now,status:'fallback',source:'ssh',pools:[],activePools:[]};
        if(effectiveLabSourceFilter==='chatgpt'){
          const wkResetMs=labActiveChatgpt?.weekly?.resetsAt?labActiveChatgpt.weekly.resetsAt*1000:null;
          const startMs=wkResetMs&&wkResetMs>now?wkResetMs-7*864e5:now-7*864e5;
          return {start:startMs,end:now,resetTimeMs:wkResetMs&&wkResetMs>now?wkResetMs:null,status:wkResetMs&&wkResetMs>now?'active':'fallback',source:'chatgpt',pools:[],activePools:[],match:r=>Number.isFinite(r?.timestampMs)&&r.timestampMs>=startMs&&r.timestampMs<=now};
        }
        if(effectiveLabSourceFilter==='external'){
          const startMs=now-7*864e5;
          return {start:startMs,end:now,resetTimeMs:null,status:'fallback',source:'external',pools:[],activePools:[],match:r=>Number.isFinite(r?.timestampMs)&&r.timestampMs>=startMs&&r.timestampMs<=now};
        }
        return rawRange;
      })();`,
    'native-panels.js Overview source-aware weekly range',
  );
  src = replaceOnce(
    src,
    `      const rangeSummaryText=preset==='weeklyQuota'
        ?weeklyLabel`,
    `      const labWeeklyLabel=range?.status==='unstarted'&&baseScopedRequests.some(r=>r.isSshPeer)
        ?text('本机周限额尚未使用 · SSH 最近 7 天','Local quota untouched · Last 7 days for SSH'):weeklyLabel;
      const sourceWeeklyLabel=effectiveLabSourceFilter==='chatgpt'
        ?(range?.resetTimeMs?text(\`\${fmtCycleFull(range.start)} - 现在（ChatGPT \${fmtCycleShort(range.resetTimeMs)} 重置）\`,\`\${fmtCycleFull(range.start)} - Now (ChatGPT resets \${fmtCycleShort(range.resetTimeMs)})\`):text('最近 7 天（ChatGPT 订阅）','Last 7 days (ChatGPT subscription)'))
        :effectiveLabSourceFilter==='external'
          ?text('最近 7 天（外接模型）','Last 7 days (external models)')
          :labWeeklyLabel;
      const rangeSummaryText=preset==='weeklyQuota'
        ?(sshOnly?text('最近 7 天（SSH）','Last 7 days (SSH)'):sourceWeeklyLabel)`,
    'native-panels.js Overview source-aware weekly label',
  );
  src = replaceOnce(
    src,
    `      const showWeeklySourceNote=Boolean(!opts.syncSharedQuotaPool&&showAccountFilter&&accountEmails.length>1&&effectiveAccountFilter==='all'&&preset==='weeklyQuota');`,
    `      const showWeeklySourceNote=Boolean(!sshOnly&&!opts.syncSharedQuotaPool&&showAccountFilter&&(effectiveLabSourceFilter==='google'||effectiveLabSourceFilter==='all')&&accountEmails.length>1&&effectiveAccountFilter==='all'&&preset==='weeklyQuota');`,
    'native-panels.js Overview source-aware weekly note',
  );
  src = replaceOnce(
    src,
    `      const buildDrillPayload=(extra={})=>({
        account:showAccountFilter?effectiveAccountFilter:undefined,`,
    `      const buildDrillPayload=(extra={})=>({
        account:showAccountFilter&&(effectiveLabSourceFilter==='google'||effectiveLabSourceFilter==='all')?effectiveAccountFilter:undefined,`,
    'native-panels.js Overview source-aware drill payload',
  );
  src = replaceOnce(
    src,
    `          h(Select,{value:preset,onChange:next=>{setPreset(next);if(next!=='custom'&&next!==opts.overviewRange)void env.change?.({overviewRange:next});},label:text('时间范围','Time range'),testId:'agy-range',items:overviewRangeItems(true)}),
          showAccountFilter&&h(Select,{value:effectiveAccountFilter,onChange:setAccountFilter,label:text('账号','Account'),testId:'agy-overview-account-filter',items:accountItems,preserveValueText:true}),`,
    `          h(Select,{value:preset,onChange:next=>{setPreset(next);if(next!=='custom'&&next!==opts.overviewRange)void env.change?.({overviewRange:next});},label:text('时间范围','Time range'),testId:'agy-range',items:overviewRangeItems(true)}),
          showLabSourceFilter&&h(Tabs,{value:effectiveLabSourceFilter,onChange:setLabSourceFilter,testId:'agy-overview-source-filter',items:labSourceItems}),
          showAccountFilter&&(effectiveLabSourceFilter==='google'||effectiveLabSourceFilter==='all')&&h(Select,{value:effectiveAccountFilter,onChange:setAccountFilter,label:text('账号','Account'),testId:'agy-overview-account-filter',items:accountItems,preserveValueText:true}),`,
    'native-panels.js Overview source filter bar',
  );
  src = replaceOnce(src,
    "sourceItems.length>0&&h(Select,{value:effectiveSourceFilter,onChange:setSourceFilter,label:text('来源','Source'),testId:'agy-overview-source-filter',items:sourceItems,preserveValueText:true})",
    "!globalThis.__agyLabManaged&&sourceItems.length>0&&h(Select,{value:effectiveSourceFilter,onChange:setSourceFilter,label:text('来源','Source'),testId:'agy-overview-source-filter',items:sourceItems,preserveValueText:true})",
    'native-panels.js hide standalone usage source selector in Lab');
  return replaceOnce(
    src,
    '        h(Heatmap,{requests:summary.requests,range,metric:viewState.heatmapMetric||\'tokens\',onMetricChange:next=>updateViewState({heatmapMetric:next})}),',
    `        showLabSourceFilter&&effectiveLabSourceFilter==='all'&&summary.requests.length>0&&(()=>{
          const groups=[['google',text('Google 订阅','Google')],['chatgpt',text('ChatGPT 订阅','ChatGPT')],['external',text('外接模型','External')]].map(([id,label])=>{
            const items=summary.requests.filter(r=>labModelSource(r?.model)===id);
            if(!items.length)return null;
            let tokens=0,cost=0,priced=0;
            for(const r of items){
              tokens+=(Number(r.inputTokens)||0)+(Number(r.cacheReadTokens)||0)+(Number(r.outputTokens)||0);
              if(Number.isFinite(r.costUsd)){cost+=r.costUsd;priced+=1;}
            }
            return {id,label,count:items.length,tokens,cost,priced};
          }).filter(Boolean);
          if(groups.length<=1)return null;
          return h('div',{className:'pt-card','data-testid':'agy-overview-source-breakdown',style:{padding:'10px 14px',display:'flex',flexWrap:'wrap',gap:'10px 18px',alignItems:'center'}},
            ...groups.map(g=>h('button',{key:g.id,type:'button',onClick:()=>setLabSourceFilter(g.id),style:{display:'inline-flex',alignItems:'center',gap:8,border:0,background:'transparent',padding:'2px 4px',borderRadius:6,cursor:'pointer',color:'var(--foreground)',font:'inherit',fontSize:12.5}},
              h('span',{style:{fontWeight:'var(--agy-fw-medium,500)'}},g.label),
              h('span',{className:'pt-muted tabular-nums'},\`\${g.count} \${text('次','req')} · \${n(g.tokens)}\${g.priced?\` · \${money(g.cost)}\`:''}\`))));
        })(),
        h(Heatmap,{requests:summary.requests,range,metric:viewState.heatmapMetric||'tokens',onMetricChange:next=>updateViewState({heatmapMetric:next})}),`,
    'native-panels.js Overview all-mode source breakdown strip',
  );
}

export async function adaptOverviewSources(libDir, { patchFile, replaceOnce }) {
  // Only the dashboard gets SSH usage. Keep it out of local quota estimates,
  // account attribution, sync, and network-facing services.
  await patchFile(path.join(libDir, 'native-host.mjs'), source => {
    let src = replaceOnce(source, 'labChatgptQuota = null,', 'labChatgptQuota = null, labSshUsage = null,',
      'native-host.mjs SSH usage source');
    src = replaceOnce(src, '          const data = sshHost\n', '          const baseUsage = sshHost\n',
      'native-host.mjs local dashboard source');
    return replaceOnce(src, '          const safetyDevice = data.localDevice || null;',
      `          const data = labMode && !sshHost && !isSshWindow() && labSshUsage
            ? labSshUsage.dashboard(baseUsage) : baseUsage;
          const safetyDevice = data.localDevice || null;`, 'native-host.mjs combine SSH dashboard');
  });
  await patchFile(path.join(libDir, 'native-panels.js'), source => patchOverviewPanels(source, replaceOnce));
}
