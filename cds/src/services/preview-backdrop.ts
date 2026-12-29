// Shared by two self-contained documents. Only the built-in shader names and
// constants enter the script. Never interpolate a branch, error or request.
export function previewBackdrop(id: 'magic-rings' | 'light-pillar') {
  const rings = id === 'magic-rings';
  const uniforms = rings ? `
    gl.uniform1f(loc.uAttenuation,10);
    gl.uniform1f(loc.uLineThickness,2);
    gl.uniform1f(loc.uBaseRadius,.35);
    gl.uniform1f(loc.uRadiusStep,.1);
    gl.uniform1f(loc.uScaleRate,.1);
    gl.uniform1f(loc.uOpacity,1);
    gl.uniform1f(loc.uNoiseAmount,.1);
    gl.uniform1f(loc.uRotation,0);
    gl.uniform1f(loc.uRingGap,1.5);
    gl.uniform1f(loc.uFadeIn,.7);
    gl.uniform1f(loc.uFadeOut,.5);
    gl.uniform1f(loc.uMouseInfluence,0);
    gl.uniform1f(loc.uHoverAmount,0);
    gl.uniform1f(loc.uHoverScale,1.2);
    gl.uniform1f(loc.uParallax,.05);
    gl.uniform1f(loc.uBurst,0);
    gl.uniform3f(loc.uColor,248/255,250/255,252/255);
    gl.uniform3f(loc.uColorTwo,174/255,180/255,189/255);
    gl.uniform1i(loc.uRingCount,6);
    gl.uniform2f(loc.uMouse,0,0);` : `
    var pillarRot=25*Math.PI/180;
    gl.uniform3f(loc.uTopColor,82/255,39/255,1);
    gl.uniform3f(loc.uBottomColor,1,159/255,252/255);
    gl.uniform1f(loc.uIntensity,1);
    gl.uniform1f(loc.uGlowAmount,.002);
    gl.uniform1f(loc.uPillarWidth,3);
    gl.uniform1f(loc.uPillarHeight,.4);
    gl.uniform1f(loc.uNoiseIntensity,.5);
    gl.uniform1f(loc.uPillarRotCos,Math.cos(pillarRot));
    gl.uniform1f(loc.uPillarRotSin,Math.sin(pillarRot));
    gl.uniform1f(loc.uWaveSin,Math.sin(.4));
    gl.uniform1f(loc.uWaveCos,Math.cos(.4));`;
  const time = rings ? 'gl.uniform1f(loc.uTime,t*.001);' : `
      var time=t*.001*.3;
      gl.uniform1f(loc.uTime,time);
      gl.uniform1f(loc.uRotCos,Math.cos(time*.3));
      gl.uniform1f(loc.uRotSin,Math.sin(time*.3));`;
  const locations = [...new Set(['uResolution', ...Array.from((uniforms + time).matchAll(/loc\.(u\w+)/g), m => m[1])])];
  // The existing CSS is also the fallback when WebGL would use a slow
  // renderer. Establish the wait page and its 400 ms first poll first.
  return `(function(){
  var id='${id}',canvas=document.getElementById(id);
  if(!canvas)return;
  var media=window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)');
  var gl,loc={},timer=null,frame=null,dirty=true,last=-Infinity,slow=0,failed=false,away=false;
  function active(){return !failed&&!away&&!document.hidden&&!(media&&media.matches);}
  function pause(){
    slow=0;last=-Infinity;
    if(timer!==null){clearTimeout(timer);timer=null;}
    if(frame!==null){cancelAnimationFrame(frame);frame=null;}
  }
  function fallback(){
    pause();
    if(failed)return;
    failed=true;
    canvas.width=canvas.height=1;
    canvas.classList.add('is-static');
  }
  function sync(){
    pause();
    canvas.classList.toggle('is-static',!gl||!active());
    if(!active())return;
    if(gl)frame=requestAnimationFrame(draw);
    else timer=setTimeout(start,650);
  }
  function shader(type,suffix){
    var s=gl.createShader(type);
    gl.shaderSource(s,document.getElementById(id+suffix).textContent);
    gl.compileShader(s);
    return s;
  }
  function init(){
    gl=canvas.getContext('webgl',{alpha:true,antialias:false,depth:false,stencil:false,
      powerPreference:'low-power',failIfMajorPerformanceCaveat:true});
    if(!gl)return false;
    var program=gl.createProgram();
    gl.attachShader(program,shader(gl.VERTEX_SHADER,'-vertex'));
    gl.attachShader(program,shader(gl.FRAGMENT_SHADER,'-fragment'));
    gl.linkProgram(program);
    if(!gl.getProgramParameter(program,gl.LINK_STATUS))return false;
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,-1,1,1,-1,1,1]),gl.STATIC_DRAW);
    var pos=gl.getAttribLocation(program,'aPosition');
    gl.enableVertexAttribArray(pos);
    gl.vertexAttribPointer(pos,2,gl.FLOAT,false,0,0);
    ${JSON.stringify(locations)}.forEach(function(name){
      loc[name]=gl.getUniformLocation(program,name);
    });${uniforms}
    return true;
  }
  function start(){
    timer=null;
    if(!active())return;
    try{if(!init())return fallback();}catch(err){return fallback();}
    sync();
  }
  function resize(){
    var w=Math.max(1,window.innerWidth),h=Math.max(1,window.innerHeight);
    var scale=Math.min(window.devicePixelRatio||1,2,4096/w,4096/h,Math.sqrt(1280*900/(w*h)));
    canvas.width=Math.max(1,Math.floor(w*scale));
    canvas.height=Math.max(1,Math.floor(h*scale));
    gl.viewport(0,0,canvas.width,canvas.height);
    gl.uniform2f(loc.uResolution,canvas.width,canvas.height);
    dirty=false;
  }
  function draw(t){
    frame=null;
    if(!active())return;
    if(t-last>=32){
      // Some software renderers still accept failIfMajorPerformanceCaveat.
      // Two consecutive visible frames under 8 fps merit the CSS fallback.
      slow=last!==-Infinity&&t-last>125?slow+1:0;
      if(slow>=2)return fallback();
      if(dirty)resize();
      last=t;
      gl.clearColor(0,0,0,0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      ${time}
      gl.drawArrays(gl.TRIANGLES,0,6);
    }
    frame=requestAnimationFrame(draw);
  }
  canvas.addEventListener('webglcontextlost',fallback);
  window.addEventListener('resize',function(){dirty=true;});
  window.addEventListener('pagehide',function(){away=true;pause();});
  window.addEventListener('pageshow',function(){if(away){away=false;sync();}});
  document.addEventListener('visibilitychange',sync);
  if(media&&media.addEventListener)media.addEventListener('change',sync);
  else if(media&&media.addListener)media.addListener(sync);
  sync();
}());`;
}
