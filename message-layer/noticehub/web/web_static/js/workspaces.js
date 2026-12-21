(() => {
  const wb = document.querySelector('#workbench');
  const api = window.superdotWorkbench;
  const surface = document.createElement('section');
  surface.className = 'concept-workspace';
  const health = document.createElement('aside');
  health.setAttribute('role', 'status');
  health.hidden = true;
  health.className = 'channel-alerts';
  wb.prepend(health);
  wb.querySelector('#wb-reconnect').after(surface);
  const healthReadError = element('p', '');
  let lastHealth = '';
  // 渠道配置出问题的提醒：直接指到设置页里那个渠道的连接卡片（#settings?<卡片名>），和桌宠的提醒同一处。
  const CHANNEL_LINKS = {qq: ['打开 QQ 接入', '#settings?qq'], wechat: ['打开微信接入', '#settings?wechat'],
    dingtalk: ['打开钉钉接入', '#settings?dingtalk'], chaoxing: ['打开学习通接入', '#settings?chaoxing']};
  async function refreshHealth() {
    if (document.hidden || document.getElementById('tab-tasks').hidden) {
      window.setTimeout(refreshHealth, 15000);
      return;
    }
    try {
      const {alerts, error} = await window.api('/api/channel-health');
      if (!alerts) throw new Error(error || '未收到渠道状态，请稍后重试。');
      if (healthReadError.isConnected) {
        healthReadError.remove();
        health.hidden = !health.childElementCount;
      }
      const signature = JSON.stringify(alerts);
      if (signature !== lastHealth) {
        health.replaceChildren();
        for (const [channel, incident] of Object.entries(alerts)) {
          const row = element('p', '');
          row.append(element('span', '', friendlyError(incident.message)));
          const [label, href] = CHANNEL_LINKS[channel] || ['查看设置', '#settings'];
          const link = element('a', '', label);
          link.href = href;
          row.append(link);
          health.append(row);
        }
        health.hidden = !health.childElementCount;
        lastHealth = signature;
      }
    } catch (error) {
      const message = '渠道状态暂时无法更新。' + friendlyError(error.message);
      if (healthReadError.textContent !== message) healthReadError.textContent = message;
      if (!healthReadError.isConnected) health.prepend(healthReadError);
      health.hidden = false;
    }
    window.setTimeout(refreshHealth, 15000);
  }
  refreshHealth();

  wb.dataset.conceptView="home";
  const captions = {blocked:'等补充',review:'待确认',interrupted:'待接续',completed:'已完成',terminated:'已终止',merged:'已并出',hidden:'已隐藏',ignored:'已忽略'};
  const dateFmt = new Intl.DateTimeFormat('zh-CN',{month:'long',day:'numeric',weekday:'long'});
  const read = k => storedPreference('sd-concept-'+k) || '';
  const save = (k,v) => { try {localStorage.setItem('sd-concept-'+k,v);} catch {} };
  let pin=read('pin'), filter='all';
  const art = window.superdotArt;
  const illustrated = () => document.documentElement.hasAttribute('data-illustrated');
  const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh-CN',{granularity:'word'}) : null;
  let listView = read('list') === 'true';
  function iconButton(control, name, label, size=19) {
    control.title = label;
    control.setAttribute('aria-label', label);
    control.innerHTML = art.icon(name, size);
    return control;
  }
  let signature='';
  function element(tag, cls, value) {
    const el=document.createElement(tag); if(cls)el.className=cls;
    if(value!=null)el.textContent=value;return el;
  }
  function button(cls,label,action){
    const b=element('button',cls,label);b.type='button';b.onclick=action;return b;
  }
  const nativeDetail=wb.querySelector('.wb-detail'), nativeGrid=nativeDetail.parentElement;
  let expanded=null;
  function collapse(){
    const previous=expanded;expanded=null;nativeGrid.append(nativeDetail);refresh(true);
    [...surface.querySelectorAll('.mag-open')].find(b=>b.dataset.order===previous)?.focus();
  }
  function inspect(id) {
    if (expanded === id) { collapse(); return; }
    api.open(id).catch(e => wb.querySelector('.wb-status').textContent = e.message);
  }
  function toolbar(){
    const bar=element('div','concept-tools');
    const create = button('concept-new','＋ 新事务',()=>wb.querySelector('#wb-new').click());
    if (illustrated()) iconButton(create, 'add', '新事务', 26);
    bar.append(create);
    return bar;
  }
  const pad = value => String(value).padStart(2,'0');
  const dayKey = date => [date.getFullYear(),pad(date.getMonth()+1),pad(date.getDate())].join('-');
  const period = new Date();
  let selectedDay = '', lastToday = dayKey(period);

  const quotes = [
    "业精于勤，荒于嬉；行成于思，毁于随。——韩愈",
    "锲而不舍，金石可镂。——荀子",
    "静以修身，俭以养德。非淡泊无以明志，非宁静无以致远。——诸葛亮",
    "路漫漫其修远兮，吾将上下而求索。——屈原",
    "博学之，审问之，慎思之，明辨之，笃行之。——《礼记》",
    "少壮不努力，老大徒伤悲。——《长歌行》",
    "天行健，君子以自强不息。——《周易》",
    "纸上得来终觉浅，绝知此事要躬行。——陆游",
    "问渠那得清如许？为有源头活水来。——朱熹",
    "学而不思则罔，思而不学则殆。——孔子",
    "愿中国青年都摆脱冷气，只是向上走。——鲁迅",
    "板凳要坐十年冷，文章不写一句空。——范文澜",
    "勤能补拙是良训，一分辛苦一分才。——华罗庚",
    "世上无难事，只要肯登攀。——毛泽东",
    "把每一件简单的事做好就是不简单，把每一件平凡的事做好就是不平凡。——张瑞敏",
    "不学自知，不问自晓，古今行事，未之有也。——王充",
    "理想是需要的，是我们前进的方向，现实有理想的指导才有前途。——周恩来",
    "滴水能把石穿透，万事功到自然成。——佚名",
    "为学须刚与恒，不刚则隋隳，不恒则退。——冯子咸",
    "只要坚持不懈，就终会有成果。——钱学森",
    "知识就是力量。——培根",
    "吾爱吾师，吾更爱真理。——亚里士多德",
    "不要因为走得太远，而忘记为什么出发。——苏格拉底",
    "我未曾见过一个早起勤奋谨慎诚实的人抱怨命运不好。——富兰克林",
    "一个人能否有成就，只看他是否具备自尊心与自信心两个条件。——苏格拉底",
    "拖延是时间的窃贼。——爱德华·杨格",
    "学习不是灌输，而是点燃火焰。——苏格拉底",
    "最困难之时，就是离成功不远之日。——拿破仑",
    "天才是百分之一的灵感加上百分之九十九的汗水。——爱迪生",
    "如果你想要和平，那就准备工作。——维吉提乌斯",
    "你今天的努力，是幸运的伏笔，当下的付出，是明日的花开。——佚名",
    "成功的秘诀，在永不改变既定的目的。——卢梭",
    "生活就像骑自行车，要保持平衡就要不断运动。——爱因斯坦",
    "不要等待机会，而要创造机会。——林肯",
    "我们最大的弱点在于放弃。成功的必然之路就是不断的重来一次。——爱迪生",
    "读书是在别人思想的帮助下，建立起自己的思想。——鲁巴金",
    "一个人只有在他努力使自己升华时，才成为真正的人。——马尔罗",
    "凡有所学，皆成性格。——培根",
    "不要为成功而努力，要为做一个有价值的人而努力。——爱因斯坦",
    "持续的专注，远比短暂的爆发更有力量。——卡耐基"
  ];

  let quoteOpen = false;
  let quoteIndex = quotes.indexOf(read('quote'));
  function nextQuote(){
    const offset = quoteIndex < 0 ? Math.floor(Math.random()*quotes.length) :
      quoteIndex + 1 + Math.floor(Math.random()*(quotes.length-1));
    quoteIndex = offset % quotes.length;
    save('quote', quotes[quoteIndex]);
  }
  nextQuote();
  const homePanel = document.getElementById('tab-tasks');
  let wasHome = !homePanel.hidden;
  new MutationObserver(() => {
    const isHome = !homePanel.hidden;
    if(isHome && !wasHome){ nextQuote(); updateGreeting(); }
    wasHome = isHome;
  }).observe(homePanel, {attributes:true, attributeFilter:['hidden']});
  window.addEventListener('pageshow', event => {
    if(event.persisted && document.body.dataset.tab === 'tasks'){ nextQuote(); updateGreeting(); }
  });

  function updateGreeting(now = new Date()){
    const header = surface.querySelector('.mag-greeting');
    if(!header) return;
    header.querySelector('.mag-epigraph').textContent = quotes[quoteIndex];
    const hour = now.getHours();
    const greeting = hour < 5 ? '夜深了' : hour < 11 ? '早上好' : hour < 14 ? '中午好' : hour < 18 ? '下午好' : '晚上好';
    const toggle = header.querySelector('.mag-quote-toggle');
    if (toggle) {
      toggle.innerHTML = art.sky(hour < 5 || hour >= 18);
      toggle.append(greeting);
      toggle.title = quotes[quoteIndex];
    } else {
      header.querySelector('h1').textContent = greeting + '。';
    }
    const clock = header.querySelector('time');
    clock.dateTime = now.toISOString();
    clock.textContent = pad(hour) + ':' + pad(now.getMinutes());
    header.querySelector('.mag-date').textContent = dateFmt.format(now);
  }
  function greetingHeader(){
    const header = element('header','concept-heading mag-greeting');
    const block = element('div'), dateline = element('div','mag-dateline');
    dateline.append(element('time'),element('span','mag-date'));
    const heading = element('h1');
    block.append(dateline,heading);
    const quote = element('p','mag-epigraph');
    if (illustrated()) {
      quote.id='mag-quote';
      quote.hidden=!quoteOpen;
      const toggle=button('mag-quote-toggle','',()=>{
        quoteOpen=!quoteOpen;
        quote.hidden=!quoteOpen;
        toggle.setAttribute('aria-expanded',String(quoteOpen));
      });
      toggle.setAttribute('aria-expanded',String(quoteOpen));
      toggle.setAttribute('aria-controls',quote.id);
      heading.append(toggle);
    }
    header.append(block,quote,toolbar());
    return header;
  }
  let range = 'year', tableView = false;
  function ledgerHeading(index, title){
    const head = element('div','mag-section-head');
    const mark=element('span','mag-index',index);
    if (illustrated()) mark.innerHTML=art.icon(index==='05'?'bars':'activity');
    head.append(mark,element('h2','',title));
    return head;
  }
  function monthPanel(records){
    const panel = element('section','mag-activity');
    const head = ledgerHeading('04','活跃度');
    const year = period.getFullYear(), month = period.getMonth();
    const today = new Date(); today.setHours(0,0,0,0);
    const dates = new Map();
    let firstYear = Math.min(year,today.getFullYear()-5), lastYear = Math.max(year,today.getFullYear()+1);
    for(const record of records){
      const created = new Date(record.created);
      if(!record.created || !Number.isFinite(created.getTime()))continue;
      firstYear = Math.min(firstYear,created.getFullYear());lastYear = Math.max(lastYear,created.getFullYear());
      const key = dayKey(created);
      if(!dates.has(key))dates.set(key,[]);
      dates.get(key).push(record);
    }
    function redraw(label){
      const next=monthPanel(records);panel.replaceWith(next);
      next.querySelector('[aria-label="'+label+'"]')?.focus({preventScroll:true});
    }
    function picker(label,options,current,onChange){
      const select=element('select');select.setAttribute('aria-label',label);
      for(const [value,text] of options)select.add(new Option(text,value,false,String(value)===String(current)));
      select.onchange=()=>{selectedDay='';onChange(select.value);redraw(label);};
      return select;
    }
    const selectors=element('div','mag-period');
    const years=Array.from({length:lastYear-firstYear+1},(_,i)=>[lastYear-i,(lastYear-i)+'年']);
    selectors.append(picker('工单年份',[['rolling','近52周'],...years],range==='rolling'?'rolling':year,value=>{
      if(value==='rolling'){range='rolling';return;}
      period.setFullYear(Number(value),month,1);if(range!=='month')range='year';
    }),picker('工单月份',[['all','全年'],...Array.from({length:12},(_,i)=>[i+1,(i+1)+'月'])],range==='month'?month+1:'all',value=>{
      if(value==='all'){range='year';return;}
      period.setMonth(Number(value)-1,1);range='month';
    }));
    const toggle=button('mag-table-toggle',tableView?'热力图':'表格',()=>{tableView=!tableView;redraw('切换活跃度视图');});
    toggle.setAttribute('aria-label','切换活跃度视图');
    selectors.append(toggle);head.append(selectors);
    const start=range==='rolling'?new Date(today):new Date(year,range==='month'?month:0,1);
    if(range==='rolling')start.setDate(start.getDate()-(start.getDay()+6)%7-51*7);
    const end=range==='rolling'?today:new Date(year,range==='month'?month+1:12,0);
    const view=element('div','mag-chart-view');
    const chart=element('div','mag-chart');
    chart.dataset.range=range;
    const detail=element('div','mag-day-detail');
    const table=element('table','mag-day-table');
    if(tableView){
      const thead=table.createTHead().insertRow();
      for(const text of ['日期','新建工单'])thead.append(element('th','',text));
    }
    const body=tableView?table.createTBody():null;
    let total=0;
    const todayKey=dayKey(today);
    function selectDay(key,count){
      selectedDay=key;
      panel.querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed','false');
      detail.replaceChildren();detail.hidden=!key;
      if(!key)return;
      panel.querySelector('[data-day="'+key+'"]')?.setAttribute('aria-pressed','true');
      detail.append(element('strong','',key+' · '+count+' 单'));
      for(const row of dates.get(key)||[])detail.append(button('',row.title,()=>inspect(row.id)));
    }
    // Each month owns four columns of eight days. Day one always starts at the top of its first column.
    for(const cursor=new Date(start.getFullYear(),start.getMonth(),1);cursor<=end;cursor.setMonth(cursor.getMonth()+1)){
      const group=element('div','mag-month-group');
      const cells=element('div','mag-days');
      const label=(cursor.getMonth()+1)+'月';
      if(!tableView){
        group.append(element('span','mag-month-label',label),cells);
        chart.append(group);
      }
      const length=new Date(cursor.getFullYear(),cursor.getMonth()+1,0).getDate();
      for(let slot=1;slot<=32;slot++){
        const date=new Date(cursor.getFullYear(),cursor.getMonth(),slot);
        if(slot>length || date<start || date>end){
          if(!tableView){
            const blank=element('span','mag-blank');blank.setAttribute('aria-hidden','true');cells.append(blank);
          }
          continue;
        }
        const key=dayKey(date);
        const count=dates.get(key)?.length||0;
        total+=count;
        const text=tableView?key:range==='month'?String(slot):'';
        const day=button(tableView?'mag-table-day':'mag-day',text,()=>selectDay(selectedDay===key?'':key,count));
        day.dataset.day=key;day.title=key+' · '+count+' 单';
        day.setAttribute('aria-label',day.title);day.setAttribute('aria-pressed',String(selectedDay===key));
        if(key===todayKey)day.setAttribute('aria-current','date');
        if(tableView){
          const tr=body.insertRow();tr.insertCell().append(day);tr.insertCell().textContent=count;
        }else{
          day.dataset.level=count===0?0:count===1?1:count<=3?2:count<=6?3:4;
          cells.append(day);
        }
        if(selectedDay===key)selectDay(key,count);
      }
    }
    detail.hidden=!selectedDay;
    if(tableView)view.classList.add('is-table');
    view.append(tableView?table:chart);
    const foot=element('div','mag-heat-foot'), legend=element('span','mag-legend');
    legend.setAttribute('aria-label','新建工单色阶：0、1、2 至 3、4 至 6、7 单及以上');legend.append('少');
    for(let level=1;level<=4;level++){const swatch=element('i');swatch.dataset.level=level;legend.append(swatch);}legend.append('多');
    const caption=range==='rolling'?'近 52 周':range==='month'?year+' 年 '+(month+1)+' 月':year+' 年';
    foot.append(element('span','',caption+' · 新建 '+total+' 单'),legend);
    const slot=element('div','mag-detail-slot');slot.append(detail);
    panel.append(head,view,slot,foot);return panel;
  }
  function projectPanel(records){
    const panel=element('section','mag-projects'),head=ledgerHeading('05','项目投入');
    head.append(element('span','mag-week','本周'));
    const start=new Date(),end=new Date();
    start.setHours(0,0,0,0);start.setDate(start.getDate()-(start.getDay()+6)%7);
    const rows=records.map(record=>({id:record.id,title:record.title,count:record.interactions.filter(stamp=>{
        const at=Date.parse(stamp);return at>=start && at<=end;
      }).length})).filter(row=>row.count).sort((a,b)=>b.count-a.count||a.title.localeCompare(b.title,'zh-CN'));
    const list=element('div','mag-bars');
    for(const item of rows){
      const row=button('mag-bar-row','',()=>inspect(item.id));
      const track=element('span','mag-track'),bar=element('i');
      bar.style.width=(item.count/rows[0].count*100)+'%';track.append(bar);
      row.append(element('span','mag-project-name',item.title),element('span','mag-count',item.count+' 次'),track);
      list.append(row);
    }
    if(!rows.length)list.append(element('p','mag-unit','本周还没有工单互动。'));
    const total=rows.reduce((sum,row)=>sum+row.count,0);
    const foot=element('div','mag-project-foot');
    foot.append(element('span','','互动合计'),element('strong','',total+' 次'));
    panel.append(head,list,foot);return panel;
  }

  const searchTools = wb.querySelector('.wb-search').cloneNode(true);
  searchTools.classList.add('mag-search');
  searchTools.id = 'mag-ticket-search-panel';
  searchTools.hidden = true;
  const searchField = searchTools.querySelector('input');
  const channelField = searchTools.querySelector('select');
  searchField.id = 'mag-ticket-search';
  channelField.id = 'mag-ticket-channel';
  let searchOpen = false;
  let searchToggle = null;
  const ticketRegion = element('div');
  surface.append(searchTools, ticketRegion);
  function searchIsActive() {
    return Boolean(searchField.value.trim() || channelField.value);
  }
  function updateSearchToggle() {
    if (!searchToggle) return;
    searchToggle.dataset.active = String(searchIsActive());
    searchToggle.setAttribute('aria-expanded', String(searchOpen));
    searchToggle.setAttribute('aria-label', searchOpen ? '收起工单搜索' : '搜索工单');
    const label = searchToggle.querySelector('.mag-search-label');
    if (label) label.textContent = searchOpen ? '收起' : '搜索';
  }
  function setSearchOpen(open) {
    searchOpen = Boolean(open);
    searchTools.hidden = !searchOpen;
    updateSearchToggle();
    if (searchOpen) searchField.focus();
  }
  function updateSearch() {
    visibleCount = 5;
    const orders = matchingOrders();
    if (expanded && !orders.some(order => order.id === expanded)) {
      expanded = null;
      nativeGrid.append(nativeDetail);
    }
    updateCounts(orders);
    const grid = ticketRegion.querySelector('.mag-grid');
    if (grid) grid.replaceWith(ticketGrid(orders));
    updateSearchToggle();
  }
  searchField.addEventListener('input', updateSearch);
  channelField.addEventListener('change', updateSearch);
  searchField.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    if (searchIsActive()) {
      searchField.value = '';
      channelField.value = '';
      updateSearch();
    } else if (searchOpen) {
      setSearchOpen(false);
      searchToggle?.focus();
    }
  });
  function matchingOrders() {
    return api.deskOrders(filter === 'archive', searchField.value.trim().toLocaleLowerCase(), channelField.value);
  }

  let visibleCount=5;
  // 换一种筛选：收起展开的工单、从头五条看起。筛选按钮和「查看待处理」（clearSearch 时连搜索条件一起清掉）共用。
  function applyFilter(key,focus,clearSearch){
    expanded=null;nativeGrid.append(nativeDetail);visibleCount=5;filter=key;
    if(clearSearch){searchField.value='';channelField.value='';}
    refresh(true);
    const target=surface.querySelector('[data-filter="'+key+'"]');
    if(focus)target?.focus();
    return target;
  }
  function inGroup(order, key) {
    if (key==='wait') return ['blocked','review','interrupted'].includes(order.state);
    if (key==='done') return order.state==='completed';
    if (key==='active') return !captions[order.state];
    return true;
  }
  function updateCounts(orders) {
    if (!illustrated()) return;
    const other = api.deskOrders(filter!=='archive',searchField.value.trim().toLocaleLowerCase(),channelField.value);
    for (const control of surface.querySelectorAll('.mag-controls [data-filter]')) {
      const key = control.dataset.filter;
      const pool = (key==='archive') === (filter==='archive') ? orders : other;
      control.querySelector('.mag-total').textContent = pool.filter(row=>inGroup(row,key)).length;
    }
  }
  function renderMagnets(orders,records){
    const header=greetingHeader();
    const controls=element('nav','mag-controls');controls.setAttribute('aria-label','工单筛选与搜索');
    for(const [key,label] of [['all','全部'],['wait','等我处理'],['active','进行中'],['done','已完成'],['archive','归档']]){
      const b=button('',label,()=>applyFilter(key,true));
      if (illustrated()) {
        const glyph={all:'all',wait:'blocked',active:'running',done:'completed',archive:'archive'}[key];
        b.title=label;
        b.setAttribute('aria-label',label);
        b.innerHTML=art.icon(glyph,16);
        b.append(element('span','mag-label',label),element('span','mag-total'));
      }
      b.dataset.filter=key;b.setAttribute('aria-pressed',String(filter===key));controls.append(b);
    }
    searchToggle=button('mag-search-toggle','',()=>setSearchOpen(!searchOpen));
    searchToggle.setAttribute('aria-controls',searchTools.id);
    const searchIcon=document.createElementNS('http://www.w3.org/2000/svg','svg');
    searchIcon.setAttribute('viewBox','0 0 24 24');searchIcon.setAttribute('aria-hidden','true');searchIcon.setAttribute('focusable','false');
    const lens=document.createElementNS('http://www.w3.org/2000/svg','circle');
    lens.setAttribute('cx','10.5');lens.setAttribute('cy','10.5');lens.setAttribute('r','6.5');
    const handle=document.createElementNS('http://www.w3.org/2000/svg','path');
    handle.setAttribute('d','m15.5 15.5 4.25 4.25');searchIcon.append(lens,handle);
    searchToggle.append(searchIcon,element('span','mag-search-label','搜索'));
    controls.append(searchToggle);
    if (illustrated()) {
      const toggle=button('mag-list-toggle','',()=>{
        listView=!listView;
        save('list',String(listView));
        refresh(true);
        surface.querySelector('.mag-list-toggle').focus({preventScroll:true});
      });
      iconButton(toggle,listView?'all':'list',listView?'切换为磁贴':'切换为列表');
      toggle.setAttribute('aria-pressed',String(listView));
      controls.append(toggle);
    }
    searchTools.hidden=!searchOpen;
    updateSearchToggle();
    const activity=element('div','mag-ledger');
    activity.append(monthPanel(records),projectPanel(records));
    surface.querySelector('.mag-greeting')?.remove();
    surface.querySelector('.mag-controls')?.remove();
    searchTools.before(header, controls);
    updateCounts(orders);
    ticketRegion.replaceChildren(ticketGrid(orders), activity);
    updateGreeting();
  }

  function showNextOrders() {
    const first=visibleCount;
    visibleCount+=5;
    refresh(true);
    surface.querySelectorAll('.mag-open')[first]?.focus();
  }

  function ticketGrid(orders) {
    const all=orders.filter(r=>inGroup(r,filter));
    const ranked=[...all].sort((a,b)=>Number(b.id===pin)-Number(a.id===pin));
    const grid=element('div','mag-grid');
    const styled=illustrated();
    if (styled) grid.classList.toggle('mag-list',listView);
    const selectedIndex=ranked.findIndex(r=>r.id===expanded);
    if(selectedIndex>=visibleCount)visibleCount=Math.ceil((selectedIndex+1)/5)*5;
    ranked.slice(0,visibleCount).forEach((r,index)=>{
      const card=element('article','mag-note');card.dataset.type=r.state;card.dataset.pinned=String(pin===r.id);
      const top=element('div','mag-top');
      const stateActions=element('div','mag-top-state-actions');
      const status=element('span','mag-state',captions[r.state]||'进行中');
      stateActions.append(status);
      const stud=button('mag-stud','',()=>{pin=pin===r.id?'':r.id;save('pin',pin);refresh(true);
        [...surface.querySelectorAll('.mag-stud')].find(b=>b.dataset.order===r.id)?.focus({preventScroll:true});});
      stud.dataset.order=r.id;stud.title=pin===r.id?'取消置顶':'置顶这件事';stud.setAttribute('aria-label',stud.title+' · '+r.title);stud.setAttribute('aria-pressed',String(pin===r.id));
      if(expanded===r.id){
        const close = button('mag-collapse','',collapse);
        close.setAttribute('aria-label','收起工单');
        close.title = '收起工单';
        close.innerHTML = '<span>收起</span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 10l5-5 5 5"/></svg>';
        stateActions.append(close);
      }
      top.append(stateActions,stud);
      const open=button('mag-open',r.title,()=>inspect(r.id));open.dataset.order=r.id;open.setAttribute('aria-expanded',String(expanded===r.id));
      const h=element('h2');h.append(open);
      const foot=element('footer','mag-foot');foot.append(element('span','',pin===r.id?'已置顶':r.source||'工单'),button('mag-enter','打开 ↗',()=>inspect(r.id)));
      const summary = [r.reason, r.request].map(text => String(text || '').trim())
        .find(text => text && text !== r.title.trim());
      const compactSummary = summary && Array.from(summary).length > 40
        ? Array.from(summary).slice(0,39).join('') + '…'
        : summary;
      card.append(top,h);
      if (!styled && compactSummary) card.append(element('p','mag-copy',compactSummary));
      card.append(foot);
      card.dataset.kind=art.classify(r);
      if (styled) {
        if (!listView && !expanded && index%5===0) card.classList.add('mag-lead');
        const stateIcon={blocked:'blocked',interrupted:'blocked',review:'review',completed:'completed'};
        const glyph=stateIcon[r.state] || (filter==='archive'?'archive':'running');
        status.insertAdjacentHTML('afterbegin',art.icon(glyph,16));
        stud.innerHTML=art.icon('pin');
        // Let the browser break the title at word boundaries where possible.
        if (segmenter) {
          const words = segmenter.segment(r.title);
          open.replaceChildren(...Array.from(words, part=>element('span','mag-word',part.segment)));
        }
        open.title=[r.title, summary].filter(Boolean).join('\n');
        if (expanded!==r.id) h.insertAdjacentHTML('afterend',art.illustration(document.documentElement.dataset.theme,card.dataset.kind));
        const origin=foot.firstElementChild;
        const showFiles=r.artifactCount>0 && ['review','completed'].includes(r.state);
        origin.title=r.source || '工单';
        origin.textContent=showFiles?r.artifactCount+' 份文件':origin.title;
        origin.insertAdjacentHTML('afterbegin',art.icon(showFiles?'file':'inbox',16));
        iconButton(foot.lastElementChild,'open','打开 · '+r.title);
      }
      if(expanded===r.id){
        card.classList.add('mag-expanded-ticket');
        card.append(nativeDetail);
      }
      if(!styled && index===visibleCount-1 && ranked.length>visibleCount){
        card.append(button('mag-load-more','再加载五条 ↓',showNextOrders));
      }
      if(expanded===r.id)grid.prepend(card);
      else grid.append(card);
    });
    if (styled && ranked.length>5) {
      const actions=element('div','mag-pages');
      if (ranked.length>visibleCount) {
        const remaining=ranked.length-visibleCount;
        const more=button('mag-load-more',remaining>5?'再加载 5 项':'展开其余 '+remaining+' 项',showNextOrders);
        more.insertAdjacentHTML('afterbegin',art.icon('more',16));
        actions.append(more);
      }
      if (visibleCount>5) actions.append(button('mag-load-less','收起',()=>{
        expanded=null;
        nativeGrid.append(nativeDetail);
        visibleCount=5;
        refresh(true);
        surface.querySelector('.mag-open')?.focus();
      }));
      grid.append(actions);
    }
    if (!grid.childElementCount) {
      const message = !api.isExecutionConfigured() ? '正在读取工单…'
        : searchField.value.trim() || channelField.value ? '没有符合条件的工单。' : '这里还没有事务。';
      const empty = element('p', 'concept-empty', message);
      if (!api.isExecutionConfigured()) empty.classList.add('waiting-for-orders');
      grid.append(empty);
    }
    return grid;
  }
  function refresh(force=false){
    if(expanded!==null && expanded!==api.selectedOrder()){expanded=null;nativeGrid.append(nativeDetail);}
    const orders=matchingOrders(), records=api.activityOrders();
    const snapshot=JSON.stringify([expanded,orders,records,api.isExecutionConfigured()]);
    if(force!==true && snapshot===signature)return;signature=snapshot;
    renderMagnets(orders,records);
  }
  window.addEventListener('superdot-order-opened',event=>{
    expanded=event.detail.id;
    if (!api.deskOrders(wb.dataset.archive === 'true', searchField.value.trim().toLocaleLowerCase(), channelField.value)
      .some(order => order.id === expanded)) {
      searchField.value = '';
      channelField.value = '';
    }
    filter=wb.dataset.archive==='true'?'archive':'all';
    refresh(true);
    const close=surface.querySelector('.mag-collapse');
    close?.focus({preventScroll:true});
    close?.scrollIntoView({block:'nearest'});
  });
  // 「查看待处理」（桌宠设置里的按钮，网址 #tasks?pending）：落到首屏的「等我处理」。
  window.addEventListener('superdot-show-pending',()=>{
    applyFilter('wait',true,true)?.scrollIntoView({block:'nearest'});
  });
  window.addEventListener('superdot-theme-change',()=>refresh(true));
  window.addEventListener('superdot-desk-update',refresh);
  function tick(){
    const now=new Date(), today=dayKey(now);
    if(lastToday!==today){
      if(range==='rolling' || dayKey(period).slice(0,7)===lastToday.slice(0,7)){period.setTime(now.getTime());selectedDay='';}
      lastToday=today;refresh(true);
    }
    updateGreeting(now);
  }
  window.setInterval(tick,1000*15);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)tick();});
  refresh(true);
})();
