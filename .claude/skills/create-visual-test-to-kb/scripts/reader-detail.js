function desktopFocus(cue, time) {
  var action = cue && cue.regions && cue.regions.find(function(a){ return time >= a.start && time < a.end; });
  return action ? action.area : cue && cue.desktop;
}

// 只在点「原尺寸」的这一刻定位。读者手动滚动后，播放、跳转都不要再抢走位置。
function revealRecordingFocus(deck, video, cue) {
  if (!cue || !cue.fullPage || video.videoWidth !== 1440 || video.videoHeight !== 1080) return;
  var area = cue.phone || desktopFocus(cue, video.currentTime);
  if (!area) return;
  // 左右补边对称，正文在 180px 字幕下的 1440×900 区域居中。长段落先读开头。
  var x = cue.phone ? .5 : area.x + area.w / 2;
  var y = area.y * area.height;
  if (!cue.phone) y += Math.min(area.h * area.height / 2, Math.max(0, deck.clientHeight / 2 - 12));
  deck.scrollLeft = (video.videoWidth - deck.clientWidth) / 2 + (x - .5) * area.width;
  deck.scrollTop = 180 + (900 - area.height) / 2 + y - deck.clientHeight / 2;
}

// 保留全景与原生播放条。竖屏录像在侧面放大，手机看横屏录像时在下方放大。
function createPlaybackDetail(video, shell) {
  if (!window.ResizeObserver || !video.requestVideoFrameCallback) return function() {};
  // 侧栏需要精确计算竖屏全景的留白。下方的特写独占一行，不依赖视频裁切能力。
  var canPlaceBeside = CSS.supports('object-view-box:inset(0 0 -12%)') && CSS.supports('width:1cqw');
  var pane = shell.querySelector('[data-vw-detail]');
  if (!pane) return function() {};
  var canvas = pane.querySelector('canvas'), ctx = canvas.getContext('2d', { alpha:false });
  if (!ctx) return function() {};
  var current = null, focus = null, region = null;
  function draw() {
    if (!region || video.seeking || video.readyState < 2) return;
    ctx.drawImage(video,region.x,region.y,region.w,region.h,0,0,canvas.width,canvas.height);
  }
  var media = pane.parentElement;
  var narrow = window.matchMedia('(max-width:640px) and (orientation:portrait)');
  function showBelow(detail) {
    if (pane.parentElement !== shell) shell.querySelector('[data-vw-pinned-sub]').after(pane);
    pane.removeAttribute('style');
    canvas.style.height = '';
    pane.hidden = false;
    video.removeAttribute('data-detail-visible');
    var w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) { pane.hidden = true; return; }
    // 以输入框或建议范围为中心。较长正文先读开头，留出上下文。
    var sourceWidth = Math.min(detail.width, Math.max(w / 1.45, Math.min(410, Math.max(320, detail.width * detail.w + 12))));
    var sourceHeight = Math.min(detail.height, sourceWidth * h / w);
    var top = detail.y * detail.height + Math.min((detail.h * detail.height - sourceHeight) / 2, -8);
    var left = (detail.x + detail.w / 2) * detail.width - sourceWidth / 2;
    region = {
      x:(1440-detail.width)/2 + Math.max(0,Math.min(detail.width-sourceWidth,left)),
      y:180+(900-detail.height)/2 + Math.max(0,Math.min(detail.height-sourceHeight,top)),
      w:sourceWidth, h:sourceHeight
    };
    var scale = Math.min(2, Math.max(1,window.devicePixelRatio,sourceWidth / w));
    if (canvas.width !== Math.round(w*scale)) canvas.width = Math.round(w*scale);
    if (canvas.height !== Math.round(h*scale)) canvas.height = Math.round(h*scale);
  }
  function layout() {
    region = null;
    if (focus && narrow.matches && !shell.matches('.is-natural,.is-pinned')
        && (!shell.matches('.is-expanded') || window.innerHeight >= 426)
        && !video.matches(':fullscreen') && video.videoWidth === 1440 && video.videoHeight === 1080) {
      showBelow(focus);
      return;
    }
    if (pane.parentElement !== media) media.appendChild(pane);
    var detail = current && current.phone;
    var width = video.clientWidth, height = video.clientHeight;
    var inset = detail && height * (detail.width + 4.32) / (detail.height + 4 + 118.8);
    // 小屏也尽量保留四成竖向上下文，让选区、改稿状态和确认入口同屏。逐步切换时不改变倍率。
    var scale = detail && Math.min(1.55, Math.max(1, (height-118)/(detail.height*.4)));
    var zoom = detail && Math.min(width - inset - 72, detail.width * scale);
    // 单个视角已足够大、没有空间、正在看原帧或在小窗常驻时保持主画面居中。
    if (!canPlaceBeside || !detail || width < 641 || height < 345 || zoom < Math.max(inset * 1.25,detail.width)
        || shell.matches('.is-natural,.is-pinned') || video.matches(':fullscreen')
        || video.videoWidth !== 1440 || video.videoHeight !== 1080) {
      pane.hidden = true;
      video.removeAttribute('data-detail-visible');
      return;
    }
    var gap = Math.min(64,(width-inset-zoom)/3);
    var left = (width-inset-gap-zoom)/2;
    var viewHeight = Math.min(height-118,zoom*1.22);
    var sourceHeight = Math.min(detail.height,viewHeight*detail.width/zoom);
    var offset = Math.min(detail.height-sourceHeight,Math.max(0,detail.y*detail.height-sourceHeight/2));
    region = {
      x:(1440-detail.width)/2, y:180+(900-detail.height)/2+offset, w:detail.width, h:sourceHeight
    };
    video.style.setProperty('--detail-left',left+'px');
    video.toggleAttribute('data-detail-visible',true);
    pane.style.left = (left+inset+gap)+'px';
    pane.style.width = zoom+'px';
    pane.style.top = ((height-viewHeight-88)/2)+'px';
    canvas.style.height = viewHeight+'px';
    // 只复制当前已解码的录像。暂停、拖动进度、倍速均不二次播放。
    if (canvas.width !== Math.round(zoom)) canvas.width = Math.round(zoom);
    if (canvas.height !== Math.round(viewHeight)) canvas.height = Math.round(viewHeight);
    pane.hidden = false;
  }
  function refresh() { layout(); draw(); }
  new ResizeObserver(refresh).observe(video);
  new MutationObserver(refresh).observe(shell, { attributes:true, attributeFilter:['class'] });
  document.addEventListener('fullscreenchange',refresh);
  narrow.addEventListener('change',refresh);
  video.addEventListener('seeking',function(){ pane.style.visibility = 'hidden'; });
  video.addEventListener('seeked',function(){ refresh(); pane.style.visibility = ''; });
  return function(cue, time) {
    var next = desktopFocus(cue, time);
    if (current !== cue || focus !== next) { current = cue; focus = next; layout(); }
    draw();
  };
}
