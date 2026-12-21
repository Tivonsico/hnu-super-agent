// The folders wrap existing settings panels. Inputs, draft state, search and save
// handlers stay with the product's controls as settings.js rebuilds the panels.
(() => {
  const settings = document.querySelector('#tab-settings');
  const inbox = document.querySelector('#tab-inbox');
  const search = document.querySelector('#settings-search');
  const enabled = () => document.documentElement.dataset.studio === 'magnets';
  const folders = {
    ai: '模型与 API Key',
    channels: '渠道与规则',
    memory: ['记忆管理','查看长期记忆与整理规则'],
    push: '手机通知',
    appearance: '主题与动效',
    system: '系统设置'

  };
  let expanded = '';
  function expand(key) {
    expanded = key;
    for (const group of settings.querySelectorAll('.settings-group')) {
      const active = group.dataset.group === key;
      group.classList.toggle('mag-expanded',active);
      group.querySelector('.mag-folder-button')?.setAttribute('aria-expanded',String(active));
    }
  }
  function hydrate() {
    for (const group of settings.querySelectorAll('.settings-group')) {
      const key=group.dataset.group, spec=folders[key];
      if(enabled() && key==='channels'){
        const labels={rules:'默认收集规则',qq:'连接 QQ',groups:'QQ 会话订阅',wechat:'连接微信','wechat-subscriptions':'微信会话订阅',dingtalk:'连接钉钉','dingtalk-subscriptions':'钉钉群订阅',chaoxing:'连接学习通','chaoxing-subscriptions':'学习通课程订阅',setup:'配置向导'};
        for(const card of group.querySelectorAll('[data-setting-anchor]')){
          const summary=card.querySelector('.settings-card > summary'),label=labels[card.dataset.settingAnchor];
          if(summary && label && summary.textContent!==label)summary.textContent=label;
        }
        for(const rules of group.querySelectorAll('.settings-card > [data-screening-channel]')){
          const detail=rules.parentElement;
          if(detail.querySelector('.mag-subscription'))continue;
          const connection=document.createElement('section');
          connection.className='mag-subscription';
          const title=document.createElement('h3');
          title.textContent=rules.dataset.screeningChannel==='chaoxing'?'课程列表':'订阅范围';
          connection.append(title);
          for(const control of [...detail.children]){
            if(control===rules)break;
            if(!control.matches('summary,[data-settings-heading],.sr-only'))connection.append(control);
          }
          detail.insertBefore(connection,rules);
          const heading=document.createElement('h3');
          heading.className='mag-rules-title';heading.textContent='处理规则';rules.prepend(heading);
        }
      }
      if(!spec || group.querySelector('.mag-folder-button'))continue;
      const button=document.createElement('button');
      button.type='button';button.className='mag-folder-button';
      const body=group.querySelector('.settings-group-body');
      body.id='mag-folder-'+key;
      button.setAttribute('aria-controls',body.id);
      button.setAttribute('aria-expanded',String(key===expanded));
      const title=document.createElement('strong');
      const label=Array.isArray(spec)?spec[0]:spec;
      const subtitle=Array.isArray(spec)?spec[1]:'';
      const graphic=document.createElement('i');
      graphic.className='mag-file-symbol';graphic.setAttribute('aria-hidden','true');
      title.textContent=label;
      // 记忆管理的文件夹标题已经足够明确，不再重复展示说明行。
      if(subtitle && key!=='memory'){
        const hint=document.createElement('span');
        hint.textContent=subtitle;
        button.append(hint);
      }
      if(key==='push'){
        const badge=document.createElement('small');
        badge.textContent='测试';
        title.append(badge);
      }
      button.append(graphic,title);
      group.prepend(button);group.classList.toggle('mag-expanded',key===expanded);
      button.onclick=()=>{
        const opening=expanded!==key;
        expand(opening?key:'');
        const one=body.querySelectorAll('.settings-card');
        if(opening && one.length===1) one[0].open=true;
        button.scrollIntoView({block:'nearest'});
      };
    }
  }
  new MutationObserver(hydrate).observe(settings,{childList:true,subtree:true});
  hydrate();
  function reveal(node) {
    if(!enabled() || search.value.trim())return;
    const group=node?.closest('.settings-group');
    if(group)expand(group.dataset.group);
  }
  settings.addEventListener('mag-reveal-setting',event=>reveal(event.target));
  settings.addEventListener('toggle',event=>{
    if(event.target.matches('.settings-card[open]'))reveal(event.target);
  },true);
  settings.addEventListener('click',event=>{
    const link=event.target.closest('[data-goto]');
    if(link)reveal(settings.querySelector('[data-setting-anchor="'+CSS.escape(link.dataset.goto)+'"]'));
  },true);
  const syncSearch=()=>settings.classList.toggle('mag-searching',!!search.value.trim());
  search.addEventListener('input',syncSearch);
  search.addEventListener('keydown',()=>queueMicrotask(syncSearch));
  function revealHash() {
    if(!enabled())return;
    if(['#settings?subscriptions','#settings?rules'].includes(location.hash))expand('channels');
    if(location.hash==='#settings?desktop-pet')expand('appearance');
  }
  window.addEventListener('hashchange',revealHash);
  revealHash();
  const dates=inbox.querySelector('#inbox-dates'),sourcePanel=inbox.querySelector('.inbox-channel-panel');
  sourcePanel.append(dates);
  const view=new URL(location.href).searchParams.get('view');
  if(enabled() && !location.hash && ['inbox','settings'].includes(view)){
    const navigate=()=>{ if (!location.hash) document.querySelector('#tab-'+view+'-button').click(); };
    if(document.readyState==='complete')navigate();
    else window.addEventListener('load',navigate,{once:true});
  }
})();
