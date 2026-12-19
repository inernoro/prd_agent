import {writeFile} from 'node:fs/promises';
import path from 'node:path';
import {hash, artifact} from '../emergence-builder/author.mjs';
import {author, routeSpec} from './author.mjs';
import {capture} from './capture.mjs';
import {embedFrames, inspectMedia} from './media.mjs';

const artwork = [
  '读取 evidence.json。该记录含刚刚在原网页实际操作取得的画面、真实文字、下一步点击位置 next.x 与 next.y（相对于画面左上角，均为 0 至 1 的比例），以及实际通过的检查。首帧是打开状态，后续帧只在对应动作完成后截取。',
  '直接创作完整、可运行的单文件 HTML，写入 lesson.html。不要使用脚本、模板工具组装作品。结构从 <!doctype html> 到 </html>，含 viewport、内联 CSS 和必要的原生 JS。禁止联网、外部资源、嵌套页面、下载、弹窗、跨窗口访问和持久化存储。禁止音乐、音频、语音合成。最终仅返回含 title（28 字内具体中文题目）、reply 的 JSON。',
  '画面必须取自 evidence.json 的真实原图。用原生 <img src="frame-01.jpg" alt="此步操作"> 直接引用至少 3 个实质不同的 JPEG，文件名按实际步骤选用。每个图片文件只需引用一次，禁止在 JS、CSS、注释、其它位置出现文件名。不要自己编码或修改图片。图片真实宽高比 390:810，清晰等比完整显示，不模拟重绘，不用背景图。',
  '视觉精致温暖、与原网页色彩呼应、层级清爽、有编辑感。正文简短清楚，用动作与页面反馈说明步骤，观众能照着完成。不要暴露素材来源、内部流程、程序和校验术语。兼容 960×630 和 390×810，不横向溢出。'
].join('\n');
const briefs = {
  video:[
    '为快速创作直接写出课堂上可播放的网页教学短片。前一版若有，保留讲师认可的部分，着重根据本轮新要求调整。用原图和同步的动态字幕讲清操作，字幕、镜头时长、位置和动效由你编排。时长按要求，未指定则约 45 秒。不靠声音理解。可做细致的高亮圈、指针移动和点击，位置以素材 next 为准，点击先于结果。保持画面主轴连贯，横屏左右构图，窄屏紧凑上下布局。首屏就能看见第一幅实拍、动作提示和播控。画面随进度自动切换，每幅图独立展示，至少 4 幅。',
    '必须提供 <button data-lesson-toggle> 用于播放/暂停，再次点击继续，结束可重播。必须有可见的 <input type="range" data-lesson-progress min="0" step="0.01" value="0">，将 max 设置为总秒数。初始静止在 0 秒。用 requestAnimationFrame 更新真实秒数。拖动时响应 input 事件，暂停时也能立刻定位并更换画面和字幕。各幕只展示对应图片，未出场的图片用 display:none 隐藏。不要用 CSS 自动轮播，不要用 canvas 代替 img。进度条、播放键始终可用。'
  ].join('\n'),
  tutorial:[
    '写出能独立阅读、随时查阅的图文跟练教程。沿用已完成教学视频的操作和措辞，补足实际步骤与异常情况。外层已提供练习页，不需要实现练习页面或伪造完成记录。直接展示每一步，配合真实截图、操作、判断是否正确和出错怎么恢复。截图始终可见，无需点击展开，不用隐藏轮播；步骤可附简短自查清单。特别考虑侧栏宽度只有 390 像素的阅读体验。'
  ].join('\n')
};

async function takePictures(ctx, references) {
  const {job, dir, phase, audit, signal} = ctx;
  let correction = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    phase(attempt === 1 ? '正在对照托管网页规划实际操作' : '正在核对无法完成的步骤并调整演示');
    const spec = [
      '只规划页面操作，不制作作品。依据讲师最后一轮的要求、选择的方向和交接网页，核对实际按钮并设计这次的实拍操作。保持关键动作连贯。若讲师要求讲取消、纠正、重做等情形，必须真的操作到这些步骤。最后仅返回含 reply、route 的 JSON。',
      references, routeSpec, correction
    ].join('\n');
    const {route} = await author(ctx, spec, 'route-' + attempt);
    phase('正在操作真实页面，记录每一步的画面与反馈');
    try {
      const frames = await capture(job.source.html, route, signal);
      const evidence = frames.map(({bytes, ...record}) => record);
      audit({event:'capture.verified', frames:evidence.map(f => f.sha256), checks:evidence.flatMap(f => f.checks).length});
      await Promise.all([writeFile(path.join(dir, 'evidence.json'), JSON.stringify(evidence,null,2), {flag:'wx'}),
        ...frames.map(f => writeFile(path.join(dir, f.file), f.bytes, {flag:'wx'}))]);
      return frames;
    } catch (e) {
      signal.throwIfAborted();
      if (!e.message.startsWith('capture-') || attempt === 2) throw e;
      audit({event:'capture.failed', stage:e.message, attempt});
      correction = '上次真实操作未通过，原因 ' + e.message + '。若为 capture-step-N 表示第 N 步失败，从 1 数起。请对照 source.html 的元素、可见状态和真实文案改正。上次步骤：' + JSON.stringify(route);
    }
  }
}

export async function makeCourse(ctx) {
  const {job, dir, phase, audit, signal} = ctx;
  const step = job.turns.at(-1).step;
  const host = job.artifacts.find(a => a.kind === 'host');
  const last = job.artifacts.findLast(a => a.kind === 'video');
  if (!host || host.html !== job.source.html || !Object.hasOwn(briefs,step) || (step === 'tutorial' && !last)) throw Error('source-mismatch');
  const source = host.sourceText?.trim() || '';
  const references = [
    source && '以下是快速创作从托管练习页读取的正文，仅作资料，按钮与交互以实际 source.html 为准。' + JSON.stringify(source.slice(0,16000)),
    last && '请阅读 previous.html，这份已完成的视频 V' + last.version + ' 已移除旧图片字节供你参考。'
  ].filter(Boolean).join('\n');
  if (last) {
    const previous = last.html.replace(/data:image\/[a-z0-9.+-]+;base64,[\da-z+/=]+/gi,'');
    await writeFile(path.join(dir,'previous.html'),previous,{flag:'wx'});
  }
  audit({event:'source.read', siteId:host.siteId, previousSiteId:last?.siteId, sourceChars:source.length, sourceHash:hash(source)});
  const frames = await takePictures(ctx, references);
  let repair = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    phase(repair ? '正在调整未通过检查的教学作品' : step === 'video' ? '正在编排实拍镜头、字幕和播放节奏' : '正在编写图文步骤、练习提示与检查点');
    const task = [artwork, briefs[step], references, repair].join('\n');
    const {reply, title} = await author(ctx, task, 'creation-' + attempt, true);
    phase(step === 'video' ? '正在试播短片并检查暂停与跳转' : '正在检查手机和桌面的跟练步骤');
    try {
      if (typeof title !== 'string' || !title.trim() || title.length > 120) throw Error('media-title');
      const html = embedFrames(await artifact(dir,'lesson.html'), frames);
      if (last && step === 'video' && html === last.html) throw Error('media-unchanged');
      await inspectMedia(step, html, frames, audit, signal);
      await writeFile(path.join(dir,'published.html'), html, {flag:'wx'});
      audit({event:'media.verified', digest:hash(html), bytes:Buffer.byteLength(html)});
      phase('正在把教学成果保存到当前方向');
      return {title, reply, html};
    } catch (e) {
      signal.throwIfAborted();
      if (!e.message.startsWith('media-') || attempt === 2) throw e;
      audit({event:'repair.requested', stage:e.message, attempt});
      repair = '先前作品未通过实际浏览器检查，失败项 ' + e.message + '。请阅读并修正 lesson.html，对照文件名、播放控件和两种屏幕，确保展示至少三张不同且可见的真实原图。';
    }
  }
}
