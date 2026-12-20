// Local artwork only. Ticket text is never interpolated into SVG.
window.superdotArt = (() => {
const glyphs={
home:'M3 3h7v18H3zM14 3h7v7h-7zM14 14h7v7h-7z',
inbox:'M3 13 6 5h12l3 8v6H3zM3 13h5l1.5 3h5l1.5-3h5',
bell:'M4 17c2-2 2-4 2-7a6 6 0 0 1 12 0c0 3 0 5 2 7H4ZM10 20q2 2 4 0M12 2v2',
settings:'M10 2h4l.7 2.4 2 .9L19 4l2 3.6-1.8 1.8v4.9l1.8 1.9-2 3.6-2.3-1.1-2 .9L14 22h-4l-.7-2.4-2-.9L5 20l-2-3.6 1.8-1.8V9.4L3 7.6 5 4l2.3 1.3 2-.9zM15.4 12a3.4 3.4 0 1 1-6.8 0 3.4 3.4 0 1 1 6.8 0',
add:'M5 12h14M12 5v14',close:'M6 6l12 12m0-12L6 18',more:'M5 9l7 7 7-7',prev:'M15 6l-6 6 6 6',next:'M9 6l6 6-6 6',open:'M5 19 19 5M6 5h13v13',
pin:'m15 3 6 6m-1-1-6 6v5l-9-9h5l6-6M9.5 14.5 3 21',
all:'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
blocked:'M12 3a9 9 0 1 1 0 18 9 9 0 1 1 0-18M12 8v5m0 3v.1',
review:'M2 12Q12-3 22 12 12 27 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
running:'M12 3a9 9 0 1 0 9 9M16 4l.3.2M20 8l.2.3',
completed:'M12 3a9 9 0 1 1 0 18 9 9 0 1 1 0-18M8 12l3 3 5-6',
archive:'M3 4h18v5H3ZM5 9v11h14V9M10 13h4',search:'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0M16 16l5 5',
calendar:'M4 6h16v15H4zM8 3v5m8-5v5M4 11h16M8 15h1m3 0h1',
clock:'M12 3a9 9 0 1 1 0 18 9 9 0 1 1 0-18M12 7v5l3.5 2',
file:'M5 3h9l5 5v13H5zM14 3v6h5M9 13h6m-6 4h4',
image:'M3 4h18v16H3ZM3 16l6-6 5 5 2-2 5 5M16.5 8h.2',
list:'M8 6h13M8 12h13M8 18h13M3 6h.5M3 12h.5M3 18h.5',
activity:'M2 13h5l3-9 4 16 3-10 2 3h3',bars:'M5 19v-8m7 8V4m7 15v-5',
compare:'M3 5h18v14H3zM12 2v20M6 9h3M6 12h3M6 15h3',check:'M4 12l5 5L20 6',back:'M20 12H4m7-7-7 7 7 7'
};
const icon=(id,size=20)=>'<svg aria-hidden="true" class="i" width="'+size+'" height="'+size+'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="'+glyphs[id]+'"/></svg>';
const ink='#283446',paper='#fffdf4';
const art={
report:`<g transform="translate(9 -12) scale(1 1.18)">
<ellipse cx="147" cy="174" rx="107" ry="10" fill="#af7129" opacity=".17" stroke="none"/>
<path fill="#649bd8" d="M24 49Q23 40 34 39L96 33Q102 33 107 39L118 50 224 39Q231 39 233 49L247 147Q247 156 238 157L55 178Q43 179 42 169Z"/>
<path fill="#32538a" d="M40 151 204 47 253 143 241 157 53 178Z"/>
<g transform="rotate(8 143 92)"><rect x="74" y="22" width="142" height="135" rx="5" fill="#c1d8fa"/><path d="M92 37h108M92 47h108M92 57h108M92 67h108M92 77h108" stroke="#82aed6" stroke-width="1.5"/></g>
<g transform="rotate(-7 140 98)">
<path d="M68 15Q68 10 74 10H190L213 34V150H68Z" fill="${paper}"/><path d="M190 10v24h23" fill="#dae2e7"/>
<path d="M87 28h63" stroke-width="5"/><path d="M88 39h36" stroke="#99a4ad" stroke-width="3"/>
<path d="M136 67v10M101 89V77h70v12" fill="none"/>
<rect x="122" y="50" width="28" height="17" rx="3" fill="#ef896d"/><rect x="87" y="89" width="28" height="17" rx="3" fill="#ffd771"/><rect x="157" y="89" width="28" height="17" rx="3" fill="#98c9b2"/>
<path d="M136 77v12"/><rect x="122" y="89" width="28" height="17" rx="3" fill="#a6bff3"/>
<path d="M84 26V11c0-12 15-12 15 0v21c0 7-9 7-9 0V13" fill="none" stroke="#405c92" stroke-width="3.5"/></g>
<path d="M54 126q2-8 10-9l185-21q9 0 6 9l-11 44q-2 9-10 9L49 178q-6 0-4-7Z" fill="#8cbaff"/>
<path d="m57 133 8-9 181-20" fill="none" stroke="#cce0ff" stroke-width="3"/>
<path d="m68 149 46-5m-47 13 27-3" fill="none" stroke="#35538a" stroke-width="3"/>
<g transform="translate(224 27) rotate(26)">
<path d="M0 7q0-6 5-6h11q6 0 6 6v115l-11 26L0 122Z" fill="#ffba39"/><path d="M7 26v93M15 26v93" stroke="#ce722b" fill="none"/><path fill="#ff8469" d="M0 18V7q0-6 5-6h11q6 0 6 6v11Z"/><path d="M0 16h22v11H0z" fill="#dfe6e9"/><path d="M0 120q5-5 11 0 5-5 11 0l-11 28Z" fill="#fff2cb"/><path d="m8 140 3 8 3-8Z" fill="${ink}"/></g>
<path d="M4 83h13M10 77v13M246 14h16M254 6v16M8 117l12 3M11 133l8-4M42 15l9 9m3-17 3 11" fill="none" stroke-width="3.2"/>
</g>`,
slides:`<g transform="translate(-2 7) rotate(7 60 58)"><path d="m38 101 21-41 26 41M60 67v22" stroke-width="5"/><rect x="17" y="22" width="86" height="57" rx="4" fill="#fffdf6"/><rect x="13" y="16" width="94" height="9" rx="4" fill="#678e75"/><path d="M60 10v6"/><path d="M49 37a16 16 0 1 0 16 16H49Z" fill="#ff926d"/><path d="M55 32v15h15q-2-13-15-15Z" fill="#ffcf42"/><path d="M75 56h15M75 64h9"/></g>`,
audio:`<g transform="translate(-3 -1) scale(1.06) rotate(13 60 60)"><path d="M19 66C12-4 108-4 101 66h-11C93 13 27 13 30 66Z" fill="#9683e6"/><path d="M19 51q-8 0-8 11v16q0 12 14 12h9V51ZM101 51q8 0 8 11v16q0 12-14 12h-9V51Z" fill="#8f80d8"/><rect x="22" y="46" width="19" height="51" rx="9" fill="#fffaf5"/><rect x="79" y="46" width="19" height="51" rx="9" fill="#fffaf5"/><path d="M48 71v6m8-14v21m8-26v31m8-22v12" stroke="#5e4e9c" stroke-width="4"/></g>`,
room:`<g transform="translate(0 2) rotate(-9 60 58)"><rect x="18" y="27" width="84" height="72" rx="9" fill="#ffb872"/><rect x="16" y="22" width="84" height="71" rx="8" fill="#fffdf3"/><path d="M16 45V30q0-8 8-8h68q8 0 8 8v15Z" fill="#f57f5f"/><path d="M35 15v15M80 15v15" stroke-width="6"/><path d="M31 60h6m11 0h6m11 0h6m11 0h4M31 76h6m11 0h6" stroke-width="5"/><circle cx="88" cy="84" r="19" fill="#ffdc67"/><path d="M88 72v12l9 5" fill="none"/></g>`,
notes:`<g transform="rotate(11 65 60)"><rect x="26" y="16" width="68" height="88" rx="6" fill="#789cd1"/><rect x="26" y="12" width="68" height="87" rx="6" fill="#fffdf4"/><path d="M39 13v85" stroke="#c6978f" stroke-width="1.5"/><path d="M20 28h13M20 44h13M20 60h13M20 76h13M20 90h13" stroke-width="4"/><path d="M49 33h30M49 45h22M49 57h28M49 69h16"/><circle cx="87" cy="82" r="21" fill="#88c99d"/><path d="m77 82 7 7 13-15" fill="none" stroke-width="4"/></g>`};
const draw=(kind)=>'<svg class="art" aria-hidden="true" viewBox="'+(kind==='report'?'0 -45 284 284':'0 0 120 120')+'" fill="none" stroke="'+ink+'" stroke-width="'+(kind==='report'?5:3.2)+'" stroke-linecap="round" stroke-linejoin="round">'+art[kind]+'</svg>';

const C={b:'#85b8f5',g:'#96d4ae',o:'#ff9073',y:'#ffd563',v:'#b29ae8',p:'#fffdf5',d:'#6079ad',k:ink,s:'#e2ecf3',w:'#ffffff',a:'#ffb1c1',n:'none'};
const p=(f,d,w=3.4)=>'<path fill="'+C[f]+'" stroke-width="'+w+'" d="'+d+'"/>',
l=(d,w)=>p('n',d,w),r=(f,x,y,w,h,t=5)=>'<rect fill="'+C[f]+'" x="'+x+'" y="'+y+'" width="'+w+'" height="'+h+'" rx="'+t+'"/>',
c=(f,x,y,z)=>'<circle fill="'+C[f]+'" cx="'+x+'" cy="'+y+'" r="'+z+'"/>',
tilt=(angle,parts,x=60,y=60)=>'<g transform="rotate('+angle+' '+x+' '+y+')">'+parts+'</g>',
tick=(x,y)=>c('g',x,y,18)+l('M'+(x-9)+' '+y+'l6 6 12-13',4),
sheet=(f='p')=>p(f,'M26 12H78L97 31V100Q97 106 91 106H26Q20 106 20 100V18Q20 12 26 12Z')+p('s','M78 12V31H97Z'),
pen=tilt(31,p('y','M78 26Q78 21 82 21H91Q95 21 95 26V86L86 103 78 86Z')+r('o',78,20,17,16,4)+p('p','M78 85H95L86 103Z')+l('M86 44v35'),86,62),
bound=(x,y)=>l('M'+x+' '+y+'v12',6),
star=(x,y)=>p('y','M'+x+' '+y+'q0 9 9 10-8 1-9 10-1-9-9-10 9-1 9-10Z',2.6);
Object.assign(art,{
 code:tilt(-5,r('d',16,21,88,67,6)+r('s',23,28,74,52,2)+p('b','M16 85H104L113 96Q113 101 105 101H15Q7 101 7 96Z')+l('M49 44 36 54 49 64M71 44l13 10-13 10M64 40 56 69M52 92H68',4)),
 sheet:tilt(6,sheet()+r('g',29,37,58,54,2)+p('p','M29 52H87V91H29Z')+l('M48 37v54M68 37v54M29 65h58M29 78h58M34 26h25')+tick(92,89)),
 mail:tilt(-9,r('y',12,29,96,67)+p('p','M12 32L60 70 108 32Q108 28 100 28H20Q12 28 12 32Z')+l('M14 92 45 59M106 92 76 59')+c('o',61,66,10)),
 travel:tilt(6,r('s',46,8,28,36)+r('y',24,27,72,73,12)+l('M37 37v51M83 37v51M48 16h24M36 102v5M84 102v5',5)+tilt(-21,r('o',46,47,27,17,3))+c('g',68,76,10)),
 generic:tilt(-9,p('y','M19 22H101V80L76 104H19Z')+p('p','M76 104V79H101Z')+l('M34 49h48M34 63h32M34 77h17')+l('M64 25l-9 12',4)+c('o',68,22,13)+c('p',64,18,3))
});

const sky=night=>'<svg viewBox="0 0 48 48" fill="#ffce55" stroke="#273441" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+(night?'<path d="M22 5A18.8 18.8 0 1 0 42 31Q17 35 22 5Z"/><path d="M34 4q.5 8 7 9-6 .5-7 8-1-7-7-8 6.5-1 7-9Z" fill="#fff8cd"/><path d="M44 21v5m-2.5-2.5h5"/>':'<circle cx="24" cy="24" r="13"/><path d="M24 2v5m0 34v5M2 24h5m34 0h5M8 8l4 4m24 24 4 4M8 40l4-4m24-24 4-4"/>')+'</svg>';
// Pixel art plotted in logical pixels. Coalesce flat runs to keep SVGs light.
const palette={
 k:'#252640',n:'#424979',b:'#5489e5',l:'#90dafe',w:'#fffdf1',y:'#ffbf40',f:'#ffeb86',o:'#ed7a31',
 r:'#f35557',s:'#a53950',m:'#6ed6af',g:'#379578',v:'#a588ed',a:'#dfc8ff',u:'#6554ae',d:'#c7cde1',h:'#fff',
 p:'#ffd19a',t:'#344fa3',c:'#ff9183',i:'#8796bc',e:'#e7eeff',j:'#bedfff',q:'#a05332'
};
function sprite(kind){
 const report=kind==='report', size=report?48:32, rows=Array.from({length:size},()=>Array(size));
 function B(col,x,y,w=1,h=1){for(let j=y;j<y+h;j++)rows[j].fill(col,x,x+w)}
 function frame(col,x,y,w,h){B('k',x+1,y,w-2,h);B('k',x,y+1,w,h-2);B(col,x+1,y+1,w-2,h-2)}
 function dot(col,x,y){B(col,x-1,y,3);B(col,x,y-1,1,3)}
 function circ(col,cx,cy,R){for(let i=-R;i<=R;i++)for(let j=-R;j<=R;j++)if(i*i+j*j<=R*R+R/3)B(col,cx+i,cy+j)}
 function stamp(x,y,lines){
  lines.forEach((row,j)=>[...row].forEach((col,i)=>{if(col!=='.') B(col,x+i,y+j)}))
 }
 if(report){
  // Blue clipboard, paper and clip
  frame('t',6,6,30,38);
  B('b',7,8,27,33);B('l',8,7,25);B('l',7,8,1,31);B('j',8,8,2);B('j',8,9);
  B('n',8,41,26,2);B('t',8,41,24);B('b',8,42,4);
  B('t',10,11,23,29);B('n',10,38,22);
  B('w',10,10,22,28);B('e',10,36,22);B('d',10,37,22);B('e',31,10,1,26);
  B('d',14,10,14,3);
  stamp(14,2,[
   '.....kkkk.....',
   '....kddddk....',
   '....khkkik....',
   '.kkkkhkkdkkkk.',
   'kheeeeeeeeeedk',
   'khddddddddddik',
   'khiiiiiiiiiiik',
   'kiiiiiiiiiiink',
   '.kkkkkkkkkkkk.'
  ]);
  B('n',12,14,12,2);B('i',12,18,17);B('i',12,21,8);
  B('m',12,28,3,4);B('g',12,31,3);
  B('b',17,25,3,7);B('t',17,31,3);
  B('c',22,23,3,9);B('r',22,31,3,1);
  // Pencil. Use separate light and dark facets along its length.
  for(let j=1;j<13;j++)stamp(35-j,21+j,['kfffyyyoooqk']);
  stamp(35,16,[
   '....kkkk....',
   '...kccrrk...',
   '..kchhrrrk..',
   '.kkcrrrrssk.',
   'khkkrrrsssk.',
   'khdkkrssssk.',
   'kkiddkkssk..',
   '.kkiddikk...',
   '..kkniik....',
   '...kkik.....',
   '....kk......'
  ]);
  stamp(19,34,[
   '...kfffyyyoooqk',
   '...kwkffyyooqk.',
   '..kwwwkkyooqk..',
   '..kwwpppkkqk...',
   '..kwppppqkk....',
   '.kkkppqqk......',
   '.kkkqqkk.......',
   '.kkkkk.........',
   'kkk............'
  ]);
  dot('h',2,14);dot('h',42,6);
 }else if(kind==='slides'){
  // Screen, feet and bar chart
  B('k',15,20,2,10);
  for(let i=0;i<7;i++){B('k',12-i,22+i,3);B('k',17+i,22+i,3)}
  frame('w',4,5,24,18);B('e',5,7,22,2);B('i',5,21,22);
  frame('b',2,3,28,5);B('l',3,4,25);B('t',3,6,26);B('j',4,4,4);
  for(const [x,y,fill,base] of [[8,15,'m','g'],[12,12,'b','t'],[16,14,'c','r'],[20,10,'y','o']]){
   B(fill,x,y,3,19-y);B(base,x,18,3)
  }
  B('n',7,19,18);
 }else if(kind==='audio'){
  // Headband, padded cups and a three-bar waveform
  circ('k',16,16,13);circ('v',16,16,11);circ('k',16,17,10);
  for(let i=7;i<26;i++)for(let j=9;j<31;j++)if((i-16)**2+(j-17)**2<82||j>=18)delete rows[j][i];
  for(let x of [2,22]){frame('u',x,16,9,12);B('v',x+1,17,6,8);B('a',x+2,18,2,5);B('n',x+1,26,7)}
  for(let x of [8,20]){frame('w',x,15,5,14);B('d',x+2,19,2,8);B('i',x+1,26,3,2)}
  B('k',14,20,1,3);B('k',16,17,1,9);B('k',18,19,1,5);B('a',13,4,7);B('a',10,6,3);
 }else if(kind==='room'){
  frame('o',3,6,26,23);frame('w',3,5,26,22);B('r',4,6,24,6);B('c',4,6,24);B('k',4,12,24);B('s',4,10,24,2);
  for(let x of [8,21]){frame('l',x,3,4,7);B('b',x+1,7,2,2)}
  for(let x of [7,12,17,22])for(let y of [15,20])B(x===7?'c':'d',x,y,3,3);
  B('d',4,25,14);
  circ('k',23,22,7);circ('o',23,22,6);circ('y',23,21,5);
  B('k',23,18,1,5);B('k',23,22,4);B('f',20,18,2);B('f',19,19,1,2);
 }else if(kind==='code'){
  frame('n',3,5,26,20);frame('l',5,7,22,16);B('e',6,8,20,2);
  frame('d',1,24,30,4);B('i',11,25,10);
  for(let j=0;j<7;j++){
   B('k',8+Math.abs(j-3),11+j,2);B('k',22-Math.abs(j-3),11+j,2);
   B('t',16-Math.floor(j/3),11+j,2);
  }
 }else if(kind==='sheet'){
  frame('g',5,2,22,28);frame('w',7,4,18,24);
  B('m',8,5,16,5);B('g',8,8,16);
  for(let x of [12,18])B('g',x,9,1,17);
  for(let y of [10,15,20,25])B('g',8,y,16);
  circ('k',24,23,7);circ('y',24,23,6);
  for(let i=0;i<4;i++)B('k',19+i,22+i,2,2);
  for(let i=0;i<6;i++)B('k',22+i,25-i,2,2);
 }else if(kind==='mail'){
  frame('o',2,6,28,21);B('y',3,7,26,17);
  for(let i=0;i<11;i++){
   B('k',3+i,24-i);B('k',28-i,24-i);
   B('w',3+i,7+i,26-i*2);B('k',3+i,8+i);B('k',28-i,8+i);
  }
  circ('k',16,18,5);circ('r',16,18,4);B('c',14,16,3);
 }else if(kind==='travel'){
  frame('i',11,1,10,11);B('k',13,3,6,6);B('w',14,4,4,4);
  B('k',8,27,4,4);B('k',20,27,4,4);frame('o',4,8,24,20);
  B('y',5,9,22,15);B('f',6,10,20);
  for(let x of [9,21]){B('q',x,9,2,18);B('n',x,15,2,4)}
  frame('m',13,14,12,8);B('w',15,16,6,2);
 }else if(kind==='generic'){
  frame('o',5,6,23,23);B('y',6,7,21,19);B('f',6,7,21,2);
  B('q',9,13,15,2);B('q',9,18,10);B('q',9,21,13);
  B('k',15,6,2,5);circ('k',16,5,5);circ('r',16,5,4);B('c',14,3,3,2);
 }else{
  frame('d',6,3,21,26);frame('b',6,2,21,25);B('l',7,3,18);B('t',7,24,19,2);B('t',7,4,3,20);B('n',10,4,1,22);
  B('w',13,7,11,7);B('n',14,9,8);B('n',14,11,6);
  for(let j of [6,11,16,21]){B('k',4,j,5,3);B('w',5,j+1,3)}
  circ('k',23,23,8);circ('g',23,23,7);circ('m',23,22,6);
  for(let i=0;i<4;i++)B('k',18+i,22+i,2,2);
  for(let i=0;i<7;i++)B('k',21+i,25-i,2,2);
 }
 const paths={};
 rows.forEach((row,y)=>{
  for(let x=0;x<size;){
   const col=row[x],start=x++;
   while(x<size && row[x]===col)x++;
   if(col)paths[col]=(paths[col]||'')+'M'+start+' '+y+'h'+(x-start)+'v1H'+start+'z';
  }
 });
 // Shift by whole sprite cells so the pixel grid stays crisp.
 const origin=({report:'-1 -1',slides:'0 -1',audio:'0 1',room:'1 1',notes:'2 1',
                code:'0 1',sheet:'2 1',mail:'0 1'})[kind] || '0 0';
 return '<svg aria-hidden="true" viewBox="'+origin+' '+size+' '+size+'" shape-rendering="crispEdges" class="art">'+Object.entries(paths).map(([k,d])=>'<path fill="'+palette[k]+'" d="'+d+'"/>').join('')+'</svg>'
}

// Flat lay studies. Per-object gradient IDs allow several instances in one document.
let edition=0;
function still(kind){
 const name='obj'+(++edition);
 const pal={
   bone:['#fffefa','#f5f2ea','#ddd9cd'],edge:['#bfb8a7','#fdfbf6','#b5ad9c'],clay:['#c48862','#a4563c','#7b392d'],
   grey:['#d9d7cc','#aaa89f','#77766e'],black:['#484944','#353736','#1f2422'],
   metal:['#8b7048','#f5dbab','#b19767','#ffeac3','#897448'],green:['#989e83','#6b7861','#465844'],blush:['#edd2c3','#d6ad96','#bf846b']
 };
 const grad=(key)=>'url(#'+name+key+')';
 const rect=(x,y,w,h,fill,rx=0)=>'<rect x="'+x+'" y="'+y+'" width="'+w+'" height="'+h+'" rx="'+rx+'" fill="'+grad(fill)+'"/>';
 const lines=(n,x,y,w,h=4,k=1)=>Array.from({length:n},(_,i)=>'<path d="M'+x+' '+(y+i*h)+'h'+(i===n-1?w*.61:w)+'" stroke="#615749" opacity=".45" stroke-width="'+k+'"/>').join('');
 const defs=Object.entries(pal).map(([key,stops])=>'<linearGradient id="'+name+key+'" x1="0" y1="0" x2="1" y2="'+(key==='metal'?0:1)+'">'+stops.map((s,i)=>'<stop offset="'+i/(stops.length-1)+'" stop-color="'+s+'"/>').join('')+'</linearGradient>').join('');
 const shadow='<filter id="'+name+'shadow" x="-70%" y="-70%" width="260%" height="260%"><feDropShadow dx="3" dy="5" stdDeviation="3.4" flood-color="#3f3529" flood-opacity=".21"/><feDropShadow dx="1" dy="1" stdDeviation=".65" flood-color="#362f21" flood-opacity=".29"/></filter>';
 const group=(angle,contents,x=110,y=90)=>'<g transform="rotate('+angle+' '+x+' '+y+')" filter="'+grad('shadow')+'">'+contents+'</g>';
 const pen=rect(0,0,7,97,'black',3)+rect(0,6,7,1.7,'metal')+rect(1,2,1,93,'grey')+rect(0,33,7,2,'metal')+rect(0,90,7,5,'metal')+'<path d="M0 95h7l-3.5 12Z" fill="'+grad('metal')+'"/><path d="M3.5 105v4" stroke="#37332b"/>'+rect(5,7,2.3,22,'metal',1);
 const plate={
 code:()=>group(-6,'<g transform="translate(-2 6)">'+rect(33,23,154,106,'black',6)+rect(39,29,142,94,'green',2)+
  '<path d="M89 60 70 76 89 92M131 60l19 16-19 16M118 51l-16 50" fill="none" stroke="#f6f4df" stroke-width="5"/>'+
  rect(18,128,184,14,'metal',5)+rect(92,129,36,4,'grey',2)+'</g>'),
 sheet:()=>group(8,rect(53,17,116,146,'green',2)+rect(49,13,116,145,'bone',2)+rect(60,30,94,21,'green')+
  Array.from({length:6},(_,i)=>rect(60,51+16*i,94,1,'grey')).join('')+
  [60,88,126,154].map(x=>rect(x,51,1,81,'grey')).join('')+lines(5,94,60,25,16,2))+
  group(15,'<g transform="translate(172 47)">'+pen+'</g>',173,90),
 mail:()=>group(-9,rect(29,38,162,106,'edge',3)+
  '<path d="M29 144 110 75 191 144Z" fill="'+grad('bone')+'"/><path d="M29 38 110 109 191 38Z" fill="'+grad('blush')+'"/>'+
  '<circle cx="110" cy="102" r="18" fill="'+grad('clay')+'"/><circle cx="110" cy="102" r="13" stroke="#e9b28b" fill="none"/>'),
 travel:()=>group(9,rect(79,9,62,45,'black',7)+rect(85,16,50,32,'bone')+rect(54,142,16,24,'black',4)+rect(150,142,16,24,'black',4)+
  rect(41,39,138,115,'clay',12)+[65,144].map(x=>rect(x,39,10,115,'black')+rect(x-1,74,12,17,'metal',1)).join('')+
  rect(87,64,45,24,'metal',2)+rect(91,68,37,16,'bone')),
 generic:()=>group(-8,rect(48,26,128,132,'grey',2)+rect(48,19,128,132,'bone',2)+
  rect(77,76,68,2,'metal')+lines(4,77,93,64,10,1.5)+rect(102,9,15,46,'metal',7)+rect(105,12,9,40,'bone',5)),

 report:()=>group(-13,rect(34,29,126,134,'clay',4)+rect(43,31,2,130,'blush',1)+rect(50,55,70,2,'metal'))+
 group(9,rect(61,20,111,136,'edge',1)+rect(60,19,111,136,'bone',1)+rect(60,18,111,136,'bone',1)+rect(60,17,111,136,'bone',1)+
 '<path stroke="#979080" stroke-width=".5" fill="none" d="M71 30h89v110H71z"/>'+lines(1,81,45,86,1,3)+lines(1,81,51,61,1,1.5)+lines(3,81,61,69)+lines(5,81,108,69)+
 '<g fill="none" stroke="#aa7050" stroke-width=".8"><path d="M81 100h68M81 96l15-12 14 7 15-13 14 4 10-13"/><path d="M81 78h68M81 89h68" opacity=".34"/></g>'+
 '<path d="M83 27V18Q83 11 77 11T71 18V37Q71 42 75 42T79 37V20" fill="none" stroke="'+grad('metal')+'" stroke-width="2"/>')+
 group(17,'<g transform="translate(177 49)">'+pen+'</g>',177,83),
 slides:()=>group(-7,rect(32,42,157,107,'grey',2))+group(6,rect(30,33,157,107,'bone',2)+rect(30,33,5,107,'clay')+rect(49,54,55,4,'black')+lines(3,49,67,47)+lines(3,49,90,52)+
 '<circle cx="143" cy="85" r="28" fill="'+grad('green')+'"/><path d="M143 85V57A28 28 0 0 1 170 92Z" fill="'+grad('blush')+'"/><circle cx="143" cy="85" r="14" fill="#eeeae0"/>'),
 audio:()=>group(12,'<g transform="translate(-7 -4) scale(1.08)"><path d="M48 115C20-9 200-9 172 115" fill="none" stroke="'+grad('metal')+'" stroke-width="10"/><path d="M46 86C47-3 173-3 174 86" fill="none" stroke="'+grad('black')+'" stroke-width="23"/><path d="M50 67C66 3 153 3 170 67" fill="none" stroke="#858379" stroke-width="1.5"/>'+
 [0,1].map(i=>'<g transform="translate('+(i?220:0)+' 0)scale('+(i?-1:1)+' 1)rotate(-9 54 114)">'+rect(34,90,36,60,'metal',18)+rect(30,96,26,47,'grey',13)+rect(44,79,34,81,'black',16)+rect(67,82,18,74,'black',9)+'<path d="M55 90v58" stroke="#696860" stroke-width="1.8"/></g>').join('')+'</g>'),
 room:()=>group(-8,rect(42,34,140,122,'grey',3)+rect(41,30,140,121,'bone',3)+rect(41,30,140,25,'clay',2)+[56,77,98,119,140,161].map(x=>rect(x,24,5,16,'metal',2)).join('')+Array.from({length:20},(_,i)=>rect(55+i%5*24,69+Math.floor(i/5)*19,12,10,i===8?'clay':'edge',1.8)).join(''))+
 group(8,'<circle cx="163" cy="125" r="32" fill="'+grad('metal')+'"/><circle cx="163" cy="125" r="27" fill="#faf6ec"/><path d="M163 104v21l12 7" fill="none" stroke="#332e28" stroke-width="3"/>'),
 notes:()=>group(12,rect(53,20,115,144,'black',6)+rect(53,17,113,143,'edge',4)+rect(53,15,113,143,'green',5)+rect(62,16,2,141,'green')+rect(66,16,1,141,'grey')+rect(80,44,47,2,'metal')+rect(80,50,32,1,'metal')+rect(135,15,7,144,'black',2)+rect(109,157,9,12,'clay'))+group(6,'<g transform="translate(176 43)">'+pen+'</g>',174,87)
 };
 return '<svg class="art" aria-hidden="true" viewBox="14 -6 192 192"><defs>'+defs+shadow+'</defs>'+(plate[kind]||plate.notes)()+'</svg>'
}

const categories = [
  ['slides', /演示稿|幻灯|答辩展示|海报|排版|设计稿|pptx?|keynote/i],
  ['sheet', /表格|统计表|报名表|统计报名|表单|数据分析|数据清洗|excel|xlsx?|csv/i],
  ['code', /编程|程序|代码|调试|开发|修复|脚本|前端|后端|bug|\.py\b|\.js\b/i],
  ['report', /报告|论文|文档|方案|撰写|写作|文案|征文|文章|docx?|word/i],
  ['notes', /复习|笔记|提纲|知识点|资料|整理重点|题库|学习计划/],
  ['audio', /音频|录音|转写|视频|剪辑|字幕|配音|mp[34]|m4a/i],
  ['room', /预约|日程|提醒|约时间|订会议室|安排会议/],
  ['mail', /通知|邮件|发信|回复|沟通|联系|邀请函/],
  ['travel', /出行|行程|旅行|出差|活动|路线|订票|车票|航班/]
];
function classify(order) {
  // Prefer the requested output over input materials. Status updates never affect the art.
  const fields = [order.title, order.request].filter(Boolean);
  const outputs = fields.map(text => text.split(/做成|整理成|转成|导出为|生成|输出为/).slice(1).at(-1)).filter(Boolean);
  for (const text of [...outputs, ...fields]) {
    const match = categories.find(([,pattern]) => pattern.test(text));
    if (match) return match[0];
  }
  return 'generic';
}
function classicNote() {
  return `<svg class="art" viewBox="0 0 144 112" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="noteSheet" x2=".3" y2="1">
      <stop stop-color="#ffe269"/><stop offset=".24" stop-color="#fff18a"/><stop offset="1" stop-color="#fff8b3"/>
    </linearGradient>
    <linearGradient id="noteCurl" x1=".2" y1=".2" x2=".8" y2=".8">
      <stop stop-color="#e2aa38"/><stop offset=".48" stop-color="#ffdf66"/><stop offset="1" stop-color="#fffbc8"/>
    </linearGradient>
    <linearGradient id="notePin">
      <stop stop-color="#bf301f"/><stop offset=".24" stop-color="#ff7d50"/><stop offset=".53" stop-color="#ed4223"/><stop offset="1" stop-color="#971f19"/>
    </linearGradient>
    <radialGradient id="noteCap" cx=".32" cy=".28" r=".75">
      <stop stop-color="#ffa373"/><stop offset=".55" stop-color="#ff633d"/><stop offset="1" stop-color="#e33421"/>
    </radialGradient>
    <filter id="noteLift" x="-40%" y="-40%" width="180%" height="190%">
      <feDropShadow dx="1.3" dy="3" stdDeviation="2.3" flood-color="#744121" flood-opacity=".35"/>
    </filter>
  </defs>
  <g filter="url(#noteLift)">
    <rect x="20" y="25" width="76" height="72" rx="1.5" transform="rotate(-14 58 61)" fill="#f99970" stroke="#d97750"/>
    <rect x="46" y="25" width="76" height="72" rx="1.5" transform="rotate(10 84 61)" fill="#95cdc3" stroke="#579e98"/>
    <path d="M51 19l76 13-12 70-76-13z" fill="#b6e5d8"/>
    <g transform="rotate(-6 71 58)">
      <path d="M31 20h80v78H31z" fill="#efbc48"/>
      <path d="M31 18h80v77H31z" fill="#fff18c"/>
      <path d="M31 18h80v54Q107 88 87 98L31 97Z" fill="url(#noteSheet)" stroke="#e6b94a" stroke-width=".8" filter="url(#noteLift)"/>
      <path d="M31 18h80" stroke="#fff8b6" stroke-width="1.4"/>
      <g fill="none" stroke="#515337" stroke-linecap="round" stroke-linejoin="round">
        <path d="M44 40l9-.4.3 9-9 .5zM44 57l9-.3.2 9-9 .3zM44 74l9 .3-.2 9-9-.2z" stroke-width="1.6"/>
        <path d="M62 45q12-1 34-.6M62 62q15-.7 29 .1M62 79q10-.6 17 0" stroke-width="2.8"/>
        <path d="m45 43 3.7 3.8Q53 40 58 36m-13 24 3.7 3.6q4.5-6.5 9-10" stroke="#df492b" stroke-width="3"/>
      </g>
      <path d="M86 98q6-7 3-20 15 2 22-6-4 18-25 26" fill="#b17328" opacity=".23"/>
      <path d="M87 98q6-7 5-18 13-.6 19-8-4 16-24 26Z" fill="url(#noteCurl)" stroke="#ddb246" stroke-width=".7"/>
      <path d="M88 97q17-9 22-23" fill="none" stroke="#fffbc9" stroke-width="1.6"/>
    </g>
  </g>
  <g transform="translate(70 34) rotate(28)">
    <ellipse rx="2.6" ry="1.5" fill="#956536"/>
    <path d="M0 0v-13" stroke="#554540" stroke-width="2.5"/>
    <path d="M-.6-1v-10" stroke="#fffbe6" stroke-width=".9"/>
    <g filter="url(#noteLift)">
      <ellipse cy="-10.5" rx="11" ry="4" fill="#a32e1e"/>
      <path d="M-11-11q0-4 5.5-7v-7h11v7Q11-15 11-11c0 5-22 5-22 0" fill="url(#notePin)"/>
      <path d="M-9-27h18v3.5c0 6-18 6-18 0Z" fill="url(#notePin)"/>
      <ellipse cy="-27" rx="9" ry="4.6" fill="url(#noteCap)" stroke="#fc6a44" stroke-width=".7"/>
      <path d="M-6-28q2-2 5.3-2m-7 18q.6-2 2.5-3" fill="none" stroke="#ffe2bd" stroke-width="1.6" stroke-linecap="round"/>
    </g>
  </g>
</svg>`;
}
function illustration(theme, kind) {
  if (theme === 'cream') return classicNote();
  if (theme === 'pixel') return sprite(kind);
  if (theme === 'atelier') return still(kind);
  return draw(kind);
}
return {icon, sky, classify, illustration};
})();
