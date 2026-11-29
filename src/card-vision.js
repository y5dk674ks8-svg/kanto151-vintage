(function(){
 const visionScriptUrl=document.currentScript&&document.currentScript.src?document.currentScript.src:document.baseURI;
 let cvPromise=null;
 function loadOpenCV(){
  if(window.cv&&window.cv.Mat)return Promise.resolve(window.cv);
  if(cvPromise)return cvPromise;
  cvPromise=new Promise((resolve,reject)=>{
   const script=document.createElement('script');script.src=new URL('../assets/opencv.js',visionScriptUrl).href;script.async=true;
   const fail=setTimeout(()=>reject(new Error('OpenCV initialisatie duurde langer dan 30 seconden.')),30000);
   script.onload=()=>{
    const c=window.cv;
    if(c&&c.Mat){clearTimeout(fail);resolve(c);return}
    if(c&&typeof c.then==='function'){c.then(v=>{clearTimeout(fail);resolve(v)},e=>{clearTimeout(fail);reject(e)});return}
    if(c){const previous=c.onRuntimeInitialized;c.onRuntimeInitialized=()=>{if(previous)previous();clearTimeout(fail);resolve(window.cv||c)}}
    else{clearTimeout(fail);reject(new Error('OpenCV is geladen, maar de cv-module ontbreekt.'))}
   };
   script.onerror=()=>{clearTimeout(fail);reject(new Error('OpenCV-bestand kon niet lokaal worden geladen.'))};
   document.head.appendChild(script);
  });
  return cvPromise;
 }
 function orderPoints(points){
  const cx=points.reduce((s,p)=>s+p.x,0)/4,cy=points.reduce((s,p)=>s+p.y,0)/4;
  const ordered=points.slice().sort((a,b)=>Math.atan2(a.y-cy,a.x-cx)-Math.atan2(b.y-cy,b.x-cx));
  let start=0,best=Infinity;
  for(let i=0;i<4;i++){const v=ordered[i].x+ordered[i].y;if(v<best){best=v;start=i}}
  const out=[0,1,2,3].map(i=>ordered[(start+i)%4]);
  if(out[1].y>out[3].y)return [out[0],out[3],out[2],out[1]];
  return out;
 }
 // Corner refinement: approxPolyDP on a card with rounded or worn corners
 // places vertices a few percent inside the card. Fit a straight line through
 // the contour points along the middle of each side (total least squares) and
 // intersect neighbouring lines; the corners then lie on the real card edge.
 function refineQuad(contour,quad){
  try{
   const data=contour.data32S;if(!data||data.length<80)return quad;
   const pts=[];for(let i=0;i<data.length;i+=2)pts.push([data[i],data[i+1]]);
   const lines=[];
   for(let s=0;s<4;s++){
    const a=quad[s],b=quad[(s+1)%4];
    const dx=b.x-a.x,dy=b.y-a.y,L=Math.hypot(dx,dy);if(L<10)return quad;
    const ux=dx/L,uy=dy/L,nx=-uy,ny=ux;
    const sel=pts.filter(([x,y])=>{const t=(x-a.x)*ux+(y-a.y)*uy,d=Math.abs((x-a.x)*nx+(y-a.y)*ny);return t>L*.15&&t<L*.85&&d<L*.05;});
    if(sel.length<12)return quad;
    let mx=0,my=0;for(const [x,y] of sel){mx+=x;my+=y}mx/=sel.length;my/=sel.length;
    let sxx=0,syy=0,sxy=0;for(const [x,y] of sel){sxx+=(x-mx)**2;syy+=(y-my)**2;sxy+=(x-mx)*(y-my)}
    const angle=.5*Math.atan2(2*sxy,sxx-syy);
    lines.push({x:mx,y:my,dx:Math.cos(angle),dy:Math.sin(angle)});
   }
   const out=[];
   for(let i=0;i<4;i++){
    const l1=lines[(i+3)%4],l2=lines[i];
    const det=l1.dx*l2.dy-l1.dy*l2.dx;if(Math.abs(det)<1e-6)return quad;
    const t=((l2.x-l1.x)*l2.dy-(l2.y-l1.y)*l2.dx)/det;
    out.push({x:l1.x+t*l1.dx,y:l1.y+t*l1.dy});
   }
   const minSide=Math.min(...[0,1,2,3].map(i=>Math.hypot(quad[(i+1)%4].x-quad[i].x,quad[(i+1)%4].y-quad[i].y)));
   if(out.some((p,i)=>!Number.isFinite(p.x)||Math.hypot(p.x-quad[i].x,p.y-quad[i].y)>minSide*.1))return quad;
   return out;
  }catch(e){return quad}
 }
 // Yellow border of WotC-era cards, measured on 60 scans (Base–Neo, Gym, LC):
 // ~3.3 % of the card width left/right, ~2.5 % of the height top/bottom.
 const BORDER_X=.033,BORDER_Y=.025;
 function expandInnerQuad(cv,inner){
  const from=cv.matFromArray(4,1,cv.CV_32FC2,[BORDER_X,BORDER_Y,1-BORDER_X,BORDER_Y,1-BORDER_X,1-BORDER_Y,BORDER_X,1-BORDER_Y]);
  const to=cv.matFromArray(4,1,cv.CV_32FC2,inner.flatMap(p=>[p.x,p.y]));
  const m=cv.getPerspectiveTransform(from,to);const h=m.data64F;
  const map=(u,v)=>{const d=h[6]*u+h[7]*v+h[8];return {x:(h[0]*u+h[1]*v+h[2])/d,y:(h[3]*u+h[4]*v+h[5])/d}};
  const out=[map(0,0),map(1,0),map(1,1),map(0,1)];
  // Midline of the border, used to verify the expansion lands on yellow.
  const mid=[];for(let k=1;k<20;k++){const t=k/20;mid.push(map(t,BORDER_Y/2),map(t,1-BORDER_Y/2),map(BORDER_X/2,t),map(1-BORDER_X/2,t))}
  from.delete();to.delete();m.delete();
  return {out,mid};
 }
 // From an approximate quad inside the yellow border, walk outward along each
 // side's normal to the end of the yellow band (= the physical card edge),
 // fit a line through those edge points with outlier rejection, and
 // intersect neighbouring lines. Points where a neighbouring card or a glare
 // streak continues the band are rejected as outliers.
 function walkToOuterEdge(mask,quad){
  const cols=mask.cols,rows=mask.rows;
  const at=(x,y)=>{x=Math.round(x);y=Math.round(y);return x>=0&&y>=0&&x<cols&&y<rows&&mask.ucharPtr(y,x)[0]>0};
  const cx=quad.reduce((a,p)=>a+p.x,0)/4,cy=quad.reduce((a,p)=>a+p.y,0)/4;
  const width=(Math.hypot(quad[1].x-quad[0].x,quad[1].y-quad[0].y)+Math.hypot(quad[2].x-quad[3].x,quad[2].y-quad[3].y))/2;
  const maxWalk=width*.14,minBand=width*.008,maxBand=width*.09;
  const lines=[];
  for(let s=0;s<4;s++){
   const a=quad[s],b=quad[(s+1)%4];
   const L=Math.hypot(b.x-a.x,b.y-a.y);if(L<10)return null;
   const ux=(b.x-a.x)/L,uy=(b.y-a.y)/L;let nx=-uy,ny=ux;
   const mx=(a.x+b.x)/2,my=(a.y+b.y)/2;if((mx-cx)*nx+(my-cy)*ny<0){nx=-nx;ny=-ny}
   const pts=[];
   for(let k=2;k<=38;k++){
    const px=a.x+(b.x-a.x)*k/40,py=a.y+(b.y-a.y)*k/40;
    let t=-width*.02,start=null,end=null,gap=0;
    for(;t<maxWalk;t+=1){
     const y=at(px+nx*t,py+ny*t);
     if(start===null){if(y)start=t;continue}
     if(y){end=t;gap=0}else if(++gap>2)break;
    }
    if(start!==null&&end!==null&&end-start>=minBand&&end-start<=maxBand)pts.push([px+nx*end,py+ny*end]);
   }
   note({stage:'walk-side',side:s,points:pts.length});
   if(pts.length<10)return null;
   let fit=fitLine(pts);
   for(let iter=0;iter<2;iter++){
    const d=pts.map(([x,y])=>Math.abs((x-fit.x)*-fit.dy+(y-fit.y)*fit.dx));
    const med=d.slice().sort((p,q)=>p-q)[d.length>>1];
    const kept=pts.filter((p,i)=>d[i]<=Math.max(2,med*3));
    if(kept.length<8){note({stage:'walk-outliers',side:s,kept:kept.length});return null}
    fit=fitLine(kept);
   }
   lines.push(fit);
  }
  const out=[];
  for(let i=0;i<4;i++){
   const l1=lines[(i+3)%4],l2=lines[i];
   const det=l1.dx*l2.dy-l1.dy*l2.dx;if(Math.abs(det)<1e-6)return null;
   const t=((l2.x-l1.x)*l2.dy-(l2.y-l1.y)*l2.dx)/det;
   out.push({x:l1.x+t*l1.dx,y:l1.y+t*l1.dy});
  }
  return out.every(p=>Number.isFinite(p.x)&&Number.isFinite(p.y))?out:null;
 }
 function fitLine(pts){
  let mx=0,my=0;for(const [x,y] of pts){mx+=x;my+=y}mx/=pts.length;my/=pts.length;
  let sxx=0,syy=0,sxy=0;for(const [x,y] of pts){sxx+=(x-mx)**2;syy+=(y-my)**2;sxy+=(x-mx)*(y-my)}
  const angle=.5*Math.atan2(2*sxy,sxx-syy);
  return {x:mx,y:my,dx:Math.cos(angle),dy:Math.sin(angle)};
 }
 // Opt-in diagnostics: set window.__kantoVisionDebug=[] to collect why each
 // candidate contour was rejected.
 function note(entry){if(Array.isArray(window.__kantoVisionDebug))window.__kantoVisionDebug.push(entry)}
 async function detect(sourceCanvas,fullResolutionCanvas){
  const cv=await loadOpenCV();
  const maxEdge=1100,scale=Math.min(1,maxEdge/Math.max(sourceCanvas.width,sourceCanvas.height));
  const input=document.createElement('canvas');input.width=Math.round(sourceCanvas.width*scale);input.height=Math.round(sourceCanvas.height*scale);
  input.getContext('2d').drawImage(sourceCanvas,0,0,input.width,input.height);
  const src=cv.imread(input),gray=new cv.Mat();
  let best=null,largeYellowComponent=false,srcPts=null,dstPts=null,transform=null,warped=null;
  const imageArea=src.cols*src.rows;
  // Prefer the actual yellow card border over a transparent sleeve edge.
  // On a neutral/white background the yellow border is a much stronger,
  // more specific signal than Canny edges, which otherwise select the sleeve.
  // OpenCV.js has no COLOR_RGBA2HSV constant (undefined -> no HSV at all)
  // and inRange needs bounds of the same size as the image; with the former
  // 1x1 bounds the yellow mask was always empty, so this sleeve-safe path
  // never ran. Convert RGBA -> RGB -> HSV and use full-size bounds.
  const rgb=new cv.Mat(),hsv=new cv.Mat(),yellowMask=new cv.Mat(),yellowClosed=new cv.Mat();
  let yellowLow=null,yellowHigh=null;
  const yellowKernelSize=Math.max(5,(Math.round(Math.min(src.cols,src.rows)*.012)|1));
  const yellowKernel=cv.getStructuringElement(cv.MORPH_RECT,new cv.Size(yellowKernelSize,yellowKernelSize));
  try{
   cv.cvtColor(src,rgb,cv.COLOR_RGBA2RGB);
   cv.cvtColor(rgb,hsv,cv.COLOR_RGB2HSV);
   // Strict card-yellow first: on a wooden table the wide range also selects
   // the wood, merging card and table into one component (real photo of a
   // 1st Edition Machamp). The wide range remains the fallback for faded,
   // dim or warm-lit cards.
   // Measured: card yellow H 19-21 S 160-185 V 184-232; wood H 13-16 V 68-160.
   // [low, high, closing iterations]: one closing step in the strict pass so
   // the narrow gap to a neighbouring card is not bridged.
   // Strictest first (sunlit oak, real photo: wood S 150-190, card S 212-220).
   const yellowRanges=[[[20,190,150,0],[36,255,255,0],1],[[18,120,170,0],[38,255,255,0],1],[[17,90,120,0],[38,255,255,0],2],[[8,35,55,0],[48,255,255,0],2]];
   for(const [low,high,closeIterations] of yellowRanges){
   if(best)break;
   yellowLow?.delete();yellowHigh?.delete();
   yellowLow=new cv.Mat(hsv.rows,hsv.cols,hsv.type(),low);
   yellowHigh=new cv.Mat(hsv.rows,hsv.cols,hsv.type(),high);
   cv.inRange(hsv,yellowLow,yellowHigh,yellowMask);
   cv.morphologyEx(yellowMask,yellowClosed,cv.MORPH_CLOSE,yellowKernel,new cv.Point(-1,-1),closeIterations);
   const yellowContours=new cv.MatVector(),yellowHierarchy=new cv.Mat();
   try{
   cv.findContours(yellowClosed,yellowContours,yellowHierarchy,cv.RETR_CCOMP,cv.CHAIN_APPROX_NONE);
   const holes=[];
   for(let i=0;i<yellowContours.size();i++){
    if(yellowHierarchy.data32S[i*4+3]!==-1){holes.push(i);continue}
    const contour=yellowContours.get(i),rect=cv.boundingRect(contour);
    // A faded border or a glare streak can break the yellow band open (real
    // photos: Oddish, Magnemite). The contour then encloses only the band, so
    // judge size and rectangularity on its convex hull, which is the card.
    const areaHull=new cv.Mat();cv.convexHull(contour,areaHull,false,true);
    const area=Math.max(cv.contourArea(contour),cv.contourArea(areaHull));areaHull.delete();
    if(area<imageArea*.08||area>imageArea*.90||rect.width<src.cols*.34||rect.height<src.rows*.38||
       rect.x<2||rect.y<2||rect.x+rect.width>src.cols-2||rect.y+rect.height>src.rows-2){
     if(area>imageArea*.02)note({stage:'yellow-filter',range:low,area:+(area/imageArea).toFixed(3),rect:[rect.x,rect.y,rect.width,rect.height],img:[src.cols,src.rows]});
     contour.delete();continue;
    }
    // A large, card-shaped yellow component means the card itself is visible.
    // Never let the transparent sleeve's stronger Canny edge replace it.
    largeYellowComponent=true;
    // Approximate the convex hull: glare or a finger can notch the yellow
    // border, which otherwise prevents a clean 4-corner approximation.
    const hull=new cv.Mat();cv.convexHull(contour,hull,false,true);
    const perimeter=cv.arcLength(hull,true);
    let accepted=null;
    for(const eps of [.008,.012,.018,.025,.035,.05,.07,.09]){
     const approx=new cv.Mat();
     cv.approxPolyDP(hull,approx,perimeter*eps,true);
     if(approx.rows===4&&cv.isContourConvex(approx)){accepted=approx;break}
     approx.delete();
    }
    hull.delete();
    if(!accepted){note({stage:'yellow-no-quad',range:low});contour.delete();continue}
    const data=accepted.data32S,points=[];
    for(let p=0;p<4;p++)points.push({x:data[p*2],y:data[p*2+1]});
    const ordered=refineQuad(contour,orderPoints(points));
    const top=Math.hypot(ordered[1].x-ordered[0].x,ordered[1].y-ordered[0].y);
    const bottom=Math.hypot(ordered[2].x-ordered[3].x,ordered[2].y-ordered[3].y);
    const left=Math.hypot(ordered[3].x-ordered[0].x,ordered[3].y-ordered[0].y);
    const right=Math.hypot(ordered[2].x-ordered[1].x,ordered[2].y-ordered[1].y);
    const ratio=((top+bottom)/2)/Math.max(1,(left+right)/2);
    const minSide=Math.min(top,bottom,left,right);
    const rectangularity=area/Math.max(1,rect.width*rect.height);
    // Real cards measure 0.71-0.73; a quad far from that is a cut-off card
    // (e.g. a glare-broken side), which gives wrong OCR crops: reject it.
    if(ratio<.62||ratio>.82||minSide<Math.min(src.cols,src.rows)*.09||rectangularity<.55){
     note({stage:'yellow-geometry',range:low,ratio,rectangularity});
     accepted.delete();contour.delete();continue;
    }
    const ratioFit=Math.exp(-Math.abs(Math.log(ratio/.714))*7);
    const score=area*ratioFit*rectangularity;
    if(!best||score>best.score)best={points:ordered,area,ratio,score,rectangularity,method:'yellow-border-hsv'};
    accepted.delete();contour.delete();
   }
   // Fallback: the outer edge touched the photo border through a neighbouring
   // card or table (real photo: Machamp between other cards on wood). The
   // inner edge of the yellow border is a clean rectangle; expand it by the
   // measured border width and check the border midline is really yellow.
   if(!best){
    for(const i of holes){
     const contour=yellowContours.get(i),area=cv.contourArea(contour),rect=cv.boundingRect(contour);
     if(area<imageArea*.06||area>imageArea*.85||rect.x<2||rect.y<2||rect.x+rect.width>src.cols-2||rect.y+rect.height>src.rows-2){contour.delete();continue}
     const hull=new cv.Mat();cv.convexHull(contour,hull,false,true);
     const perimeter=cv.arcLength(hull,true);let accepted=null;
     for(const eps of [.01,.018,.025,.035,.05,.07]){const approx=new cv.Mat();cv.approxPolyDP(hull,approx,perimeter*eps,true);if(approx.rows===4&&cv.isContourConvex(approx)){accepted=approx;break}approx.delete()}
     hull.delete();
     if(!accepted){note({stage:'inner-no-quad',range:low});contour.delete();continue}
     const d=accepted.data32S,pts=[];for(let p=0;p<4;p++)pts.push({x:d[p*2],y:d[p*2+1]});accepted.delete();
     const inner=refineQuad(contour,orderPoints(pts));contour.delete();
     const cxIn=inner.reduce((a,p)=>a+p.x,0)/4,cyIn=inner.reduce((a,p)=>a+p.y,0)/4;
     const expanded=expandInnerQuad(cv,inner);
     const walked=walkToOuterEdge(yellowClosed,inner);
     const quadRatio=q=>((Math.hypot(q[1].x-q[0].x,q[1].y-q[0].y)+Math.hypot(q[2].x-q[3].x,q[2].y-q[3].y))/2)/Math.max(1,(Math.hypot(q[3].x-q[0].x,q[3].y-q[0].y)+Math.hypot(q[2].x-q[1].x,q[2].y-q[1].y))/2);
     // The walked edge must enclose the inner quad and have a card shape.
     const encloses=walked&&inner.every((p,k)=>Math.hypot(walked[k].x-cxIn,walked[k].y-cyIn)>Math.hypot(p.x-cxIn,p.y-cyIn));
     note({stage:'inner-walk-geometry',walkedRatio:walked?quadRatio(walked):null,encloses});
     const out=walked&&encloses&&quadRatio(walked)>.64&&quadRatio(walked)<.78?walked:expanded.out;
     const mid=expanded.mid;
     note({stage:'inner-walk',walked:Boolean(walked&&out===walked)});
     if(out.some(p=>p.x<-2||p.y<-2||p.x>src.cols+1||p.y>src.rows+1)){note({stage:'inner-outside'});continue}
     let yellowHits=0;for(const q of mid){const x=Math.round(q.x),y=Math.round(q.y);if(x>=0&&y>=0&&x<src.cols&&y<src.rows&&yellowClosed.ucharPtr(y,x)[0])yellowHits++}
     const top=Math.hypot(out[1].x-out[0].x,out[1].y-out[0].y),bottom=Math.hypot(out[2].x-out[3].x,out[2].y-out[3].y);
     const left=Math.hypot(out[3].x-out[0].x,out[3].y-out[0].y),right=Math.hypot(out[2].x-out[1].x,out[2].y-out[1].y);
     const ratio=((top+bottom)/2)/Math.max(1,(left+right)/2),yellowShare=yellowHits/mid.length;
     note({stage:'inner-candidate',ratio,yellowShare});
     if(ratio<.62||ratio>.80||yellowShare<.6)continue;
     const outerArea=((top+bottom)/2)*((left+right)/2);
     const score=outerArea*Math.exp(-Math.abs(Math.log(ratio/.714))*7)*yellowShare;
     if(!best||score>best.score)best={points:out,area:outerArea,ratio,score,rectangularity:yellowShare,method:'yellow-border-inner'};
    }
   }
   }finally{yellowContours.delete();yellowHierarchy.delete();}
   }
  }finally{
   [rgb,hsv,yellowMask,yellowClosed,yellowLow,yellowHigh,yellowKernel].forEach(m=>{if(m&&m.delete)try{m.delete()}catch(e){}});
  }
  // If a substantial yellow card-shaped component was found but could not be
  // validated, fail closed. Canny would otherwise happily select a larger sleeve edge.
  if(!best&&largeYellowComponent){
   return {found:false,reason:'Gele kaartcontour gevonden maar geometrisch niet betrouwbaar genoeg; sleeve-contour bewust niet gebruikt.'};
  }
  // Non-yellow cards may still use the geometric edge detector fallback.
  const passes=[
   {blur:3,low:30,high:90,kernel:3,eps:[.015,.025,.04,.05]},
   {blur:5,low:30,high:90,kernel:3,eps:[.015,.025,.04,.05]},
   {blur:5,low:40,high:120,kernel:5,eps:[.015,.025,.04,.05]},
   {blur:3,low:20,high:60,kernel:3,eps:[.015,.025,.04,.05]},
   {blur:7,low:40,high:120,kernel:5,eps:[.015,.03,.05]}
  ];
  try{
   cv.cvtColor(src,gray,cv.COLOR_RGBA2GRAY);
   if(!best){
  for(const pass of passes){
    const blurred=new cv.Mat(),edges=new cv.Mat(),closed=new cv.Mat();
    const kernel=cv.getStructuringElement(cv.MORPH_RECT,new cv.Size(pass.kernel,pass.kernel));
    const contours=new cv.MatVector(),hierarchy=new cv.Mat();
    try{
     cv.GaussianBlur(gray,blurred,new cv.Size(pass.blur,pass.blur),0,0,cv.BORDER_DEFAULT);
     cv.Canny(blurred,edges,pass.low,pass.high);
     cv.morphologyEx(edges,closed,cv.MORPH_CLOSE,kernel,new cv.Point(-1,-1),2);
     cv.findContours(closed,contours,hierarchy,cv.RETR_LIST,cv.CHAIN_APPROX_SIMPLE);
     for(let i=0;i<contours.size();i++){
      const contour=contours.get(i),area=cv.contourArea(contour),rect=cv.boundingRect(contour);
      if(area<imageArea*.055||area>imageArea*.90||rect.width<src.cols*.34||rect.height<src.rows*.38){
       contour.delete();continue;
      }
      // Reject every contour touching the photo boundary. A clipped background/table edge can create a larger, convincing false card quadrilateral.
      const touches=(rect.x<2)+(rect.y<2)+(rect.x+rect.width>src.cols-2)+(rect.y+rect.height>src.rows-2);
      if(touches>=1){contour.delete();continue}
      const perimeter=cv.arcLength(contour,true);
      let accepted=null;
      for(const eps of pass.eps){
       const approx=new cv.Mat();
       cv.approxPolyDP(contour,approx,perimeter*eps,true);
       if(approx.rows===4&&cv.isContourConvex(approx)){accepted=approx;break}
       approx.delete();
      }
      if(!accepted){contour.delete();continue}
      const data=accepted.data32S,points=[];
      for(let p=0;p<4;p++)points.push({x:data[p*2],y:data[p*2+1]});
      const ordered=orderPoints(points);
      const top=Math.hypot(ordered[1].x-ordered[0].x,ordered[1].y-ordered[0].y);
      const bottom=Math.hypot(ordered[2].x-ordered[3].x,ordered[2].y-ordered[3].y);
      const left=Math.hypot(ordered[3].x-ordered[0].x,ordered[3].y-ordered[0].y);
      const right=Math.hypot(ordered[2].x-ordered[1].x,ordered[2].y-ordered[1].y);
      const ratio=((top+bottom)/2)/Math.max(1,(left+right)/2);
      const minSide=Math.min(top,bottom,left,right);
      const rectangularity=area/Math.max(1,rect.width*rect.height);
      // A Pokémon card has a physical width/height ratio close to 0.714.
      // Reject broad, clipped or merged contours (e.g. the previous 0.863 Machamp false quad).
      if(ratio<.58||ratio>.84||minSide<Math.min(src.cols,src.rows)*.09||rectangularity<.30){
       accepted.delete();contour.delete();continue;
      }
      // Strongly prioritize the real card aspect ratio so a larger, merged neighboring contour
      // cannot win merely because it encloses more pixels.
      const ratioFit=Math.exp(-Math.abs(Math.log(ratio/.714))*7);
      const score=area*ratioFit*rectangularity;
      if(!best||score>best.score){
       best={points:ordered,area,ratio,score,rectangularity};
      }
      accepted.delete();contour.delete();
     }
    }finally{
     [blurred,edges,closed,kernel,contours,hierarchy].forEach(m=>{if(m&&m.delete)try{m.delete()}catch(e){}});
    }
   }
  }
   if(!best)return {found:false,reason:'Geen betrouwbare kaartcontour gevonden na meerdere detectiepogingen.'};
   const points=best.points,W=744,H=1039;
   srcPts=cv.matFromArray(4,1,cv.CV_32FC2,points.flatMap(p=>[p.x,p.y]));
   dstPts=cv.matFromArray(4,1,cv.CV_32FC2,[0,0,W-1,0,W-1,H-1,0,H-1]);
   transform=cv.getPerspectiveTransform(srcPts,dstPts);warped=new cv.Mat();
   cv.warpPerspective(src,warped,transform,new cv.Size(W,H),cv.INTER_CUBIC,cv.BORDER_REPLICATE,new cv.Scalar());
   const output=document.createElement('canvas');output.width=W;output.height=H;cv.imshow(output,warped);
   // Use the original decoded photograph for the number image. The detector runs on a smaller working copy, but its corner coordinates are mapped back to the original pixels before perspective correction.
   const numberBase=fullResolutionCanvas||sourceCanvas;
   const sx=numberBase.width/sourceCanvas.width,sy=numberBase.height/sourceCanvas.height;
   const fullPoints=points.map(p=>({x:(p.x/scale)*sx,y:(p.y/scale)*sy}));
   const topFull=Math.hypot(fullPoints[1].x-fullPoints[0].x,fullPoints[1].y-fullPoints[0].y);
   const bottomFull=Math.hypot(fullPoints[2].x-fullPoints[3].x,fullPoints[2].y-fullPoints[3].y);
   const leftFull=Math.hypot(fullPoints[3].x-fullPoints[0].x,fullPoints[3].y-fullPoints[0].y);
   const rightFull=Math.hypot(fullPoints[2].x-fullPoints[1].x,fullPoints[2].y-fullPoints[1].y);
   const numberW=Math.max(744,Math.min(2400,Math.round((topFull+bottomFull)/2)));
   const numberH=Math.max(1039,Math.min(3400,Math.round((leftFull+rightFull)/2)));
   const fullSrc=cv.imread(numberBase),fullPts=cv.matFromArray(4,1,cv.CV_32FC2,fullPoints.flatMap(p=>[p.x,p.y]));
   const numberDst=cv.matFromArray(4,1,cv.CV_32FC2,[0,0,numberW-1,0,numberW-1,numberH-1,0,numberH-1]);
   const numberTransform=cv.getPerspectiveTransform(fullPts,numberDst),numberWarp=new cv.Mat();
   cv.warpPerspective(fullSrc,numberWarp,numberTransform,new cv.Size(numberW,numberH),cv.INTER_CUBIC,cv.BORDER_REPLICATE,new cv.Scalar());
   const numberOutput=document.createElement('canvas');numberOutput.width=numberW;numberOutput.height=numberH;cv.imshow(numberOutput,numberWarp);
   [fullSrc,fullPts,numberDst,numberTransform,numberWarp].forEach(m=>{if(m&&m.delete)try{m.delete()}catch(e){}});
   return {found:true,canvas:output,numberCanvas:numberOutput,confidence:Math.min(1,best.area/imageArea*2),ratio:best.ratio,rectangularity:best.rectangularity,points:points.map(p=>({x:p.x/scale,y:p.y/scale})),method:best.method||'multi-pass-contour-ratio-validated'};
  }finally{
   [src,gray,srcPts,dstPts,transform,warped].forEach(m=>{if(m&&m.delete)try{m.delete()}catch(e){}});
  }
 }
 window.KantoCardVision={loadOpenCV,detect};
})();