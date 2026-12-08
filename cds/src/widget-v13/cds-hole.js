/* CDS 黑洞 —— 可选，无依赖。一段片元着色器：沿每条视线积分光在史瓦西黑洞周围的弯曲，穿过吸积盘就发光。
   const draw = mountCdsHole(canvas);        // WebGL 不可用时返回 null，面板会退回普通的光环
   draw([r, g, b], grow);                    // 颜色 0–1；grow 0 = 只有贴着黑影的一圈光，1 = 盘完全展开。画面是静态的，只在 grow 变化时重画
*/
function mountCdsHole(canvas) {
  const FRAG = `
precision highp float;
uniform vec2 R; uniform float G; uniform vec3 C;
vec4 ray(vec2 uv) {                                           // 一条视线看到的颜色（已乘透明度）
  float k = .1, Ro = mix(3.5, 4.9, G * G * (3. - 2. * G));    // 视线只比盘面高一点点；Ro 是盘的外沿，随 grow 向外长
  vec3 fw = vec3(0., -sin(k), -cos(k)), up = vec3(0., cos(k), -sin(k));
  vec3 p = -12. * fw + vec3(uv.x, 0., 0.) + up * uv.y, v = fw, L = cross(p, v), col = vec3(0.);
  float h2 = dot(L, L), a = 0., n = 0.;
  for (int i = 0; i < 130; i++) {
    float r2 = dot(p, p), rr = sqrt(r2);
    if (r2 < 1.) { a = 1.; break; }                           // 掉进视界：纯黑
    if (r2 > 170. && dot(p, v) > 0.) break;                   // 已经飞远
    float dt = .03 + .04 * rr, y = p.y;
    v -= 1.5 * h2 * p / (r2 * r2 * rr) * dt;                  // 引力把光线掰弯
    p += v * dt;
    if (y * p.y < 0.) n++;                                    // 数一数穿过盘面几次
    float r = length(p.xz);
    float I = exp(-p.y * p.y / TH)                            // 盘是很薄的一层发光气体，离盘面越远越暗
            * smoothstep(2.5, 2.9, r) * smoothstep(Ro, Ro - 1.2, r) * pow(3. / r, PW)   // 内沿最亮，向外很快暗下去，所以线细、两端收尖
            * pow(1. + .15 * p.x / r, 3.)                     // 朝我们转来的一侧更亮
            * mix(1., smoothstep(2.75, 3.2, sqrt(h2)), step(1.5, n))   // 绕了黑洞不止半圈的光只剩一圈碎线，淡掉
            * dt * GAIN * (1. - a);
    col += mix(C, vec3(1.), min(I * 3., .3)) * I;                  // 最亮处偏白，其余保持状态色
    a += I * .7;
  }
  col = 1. - exp(-col * 2.4);                                 // 亮处柔和地收住，不会一片死白，状态色留得住
  return vec4(col, max(a, max(col.r, max(col.g, col.b))));
}
void main() {                                                 // 每个像素取 2×2 条视线求平均，小图才不会有锯齿
  vec4 sum = vec4(0.);
  for (int i = 0; i < 2; i++) for (int j = 0; j < 2; j++) {
    vec2 uv = ((gl_FragCoord.xy + vec2(float(i), float(j)) * .5 - .25) * 2. - R) / R.y * SCALE;
    sum += ray(mat2(.978, .208, -.208, .978) * uv);           // 整体斜 12°
  }
  gl_FragColor = min(sum / 4., 1.);
}`.replace('TH', '.012').replace('PW', '4.2').replace('GAIN', '7.5').replace('SCALE', '6.3');                                  // 画面半宽 = 6.3 个史瓦西半径：盘外沿 4.9，四周留边；那圈光正好落在线绕成的环上
  const gl = canvas.getContext('webgl');
  if (!gl) return null;
  const shader = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
  const prog = gl.createProgram();
  gl.attachShader(prog, shader(gl.VERTEX_SHADER, 'attribute vec2 p; void main() { gl_Position = vec4(p, 0., 1.); }'));
  gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, FRAG));
  gl.bindAttribLocation(prog, 0, 'p');
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
  gl.useProgram(prog);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);   // 一个盖住整个画布的三角形
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const U = name => gl.getUniformLocation(prog, name);

  let tone = [1, 1, 1], raf = 0, g = 0, goal = 0, last = 0;
  const frame = now => {
    const px = Math.round(canvas.clientWidth * Math.min(devicePixelRatio, 3));
    if (px && canvas.width !== px) canvas.width = canvas.height = px;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(U('R'), canvas.width, canvas.height);
    const step = Math.min(now - (last || now), 50) / (goal > g ? 480 : 220);        // 展开 0.48 秒，收回 0.22 秒
    g = goal > g ? Math.min(goal, g + step) : Math.max(goal, g - step);
    last = now;
    gl.uniform1f(U('G'), g);
    gl.uniform3fv(U('C'), tone);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    raf = g !== goal ? requestAnimationFrame(frame) : (last = 0);                // 只有盘正在伸缩时才逐帧画，其余时间不耗资源
  };
  return (color, grow) => { tone = color; goal = grow; if (!raf) raf = requestAnimationFrame(frame); };
}
