/* Hoop house rave: the sky behind the page.
 *
 * A fragment shader draws a lattice of triangles wrapped around the "sun" at the foot of the
 * title's arches. The lattice lives in log-polar space, so every row is a hoop, each hoop is
 * a fixed ratio bigger than the one inside it, and sliding the lattice outward is an endless
 * zoom. Each triangle splits Sierpinski-fashion as it grows: the middle becomes a pane of
 * coloured glass and the three corners split again. The whole lattice brightens a little on every
 * beat, and its colours drift once around the colour wheel every HUE_BEATS beats.
 *
 * Without WebGL the page keeps the still CSS backdrop underneath the canvas.
 */
(function () {
  "use strict";

  var root = document.querySelector(".rave");
  var canvas = document.getElementById("rave-sky");
  var arch = document.querySelector(".rave-arch");
  var toggle = document.getElementById("rave-motion");
  if (!root || !canvas || !arch) return;

  var BPM = 122;
  var BEAT = 60 / BPM; // seconds
  var SPEED = 0.18; // how fast the animation's clock runs; 1 is in time with the music
  var COLS = 14; // triangles around the sun in each row; keep in step with the shader
  var WRAP = COLS * 4; // rows after which the pattern repeats exactly
  var ROWS_PER_BEAT = 1 / 8; // how fast the hoops travel outward
  var HUE_BEATS = 128; // beats for the colours to go once around the wheel (about a minute at full speed)
  var ARCH_RADIUS = 0.4; // radius of the outer arch as a share of the title's width
  var MAX_SCALE = 1.5; // canvas pixels per CSS pixel, at most
  var MAX_PIXELS = 1.8e6;

  var VERTEX = "attribute vec2 a_pos; void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }";

  var FRAGMENT = [
    "precision highp float;",
    "uniform vec2 u_sun;", // centre of the arches, canvas px from the bottom left
    "uniform float u_unit;", // radius of the outer arch, canvas px
    "uniform float u_px;", // canvas px per CSS px
    "uniform float u_flow;", // rows travelled outward, wraps at WRAP
    "uniform float u_spin;", // slow turn, in lattice columns, wraps at COLS
    "uniform float u_beat;", // beats, wraps at 64
    "uniform float u_wob;", // phase of the twist, radians
    "uniform float u_hue;", // how far the colours have drifted around the wheel, radians

    "const float PI = 3.14159265359;",
    "const float COLS = " + COLS + ".0;",
    "const float WRAP = " + WRAP + ".0;",
    "const float DTH = 2.0 * PI / COLS;",
    "const float ROW = DTH * 0.8660254;", // row height in log-radius that keeps the triangles equilateral

    "float hash(vec3 p) {",
    "  p = fract(p * vec3(0.1031, 0.1030, 0.0973));",
    "  p += dot(p, p.yzx + 33.33);",
    "  return fract((p.x + p.y) * p.z);",
    "}",

    "vec3 hue(float i) {",
    "  i = mod(i, 4.0);",
    "  if (i < 1.0) return vec3(1.00, 0.90, 0.00);", // smiley sun
    "  if (i < 2.0) return vec3(0.24, 1.00, 0.56);", // chlorophyll
    "  if (i < 3.0) return vec3(0.10, 0.78, 0.72);", // glasshouse teal
    "  return vec3(1.00, 0.24, 0.95);", // grow light
    "}",

    // The palette, turned around the colour wheel (a rotation about the grey axis).
    "vec3 tint(float i) {",
    "  vec3 c = hue(i);",
    "  vec3 k = vec3(0.57735);",
    "  float ca = cos(u_hue);",
    "  return max(c * ca + cross(k, c) * sin(u_hue) + k * dot(k, c) * (1.0 - ca), 0.0);",
    "}",

    // Light from a strut at distance e (px) across a triangle of the given side (px).
    "float strutLight(float e, float side) {",
    "  float w = 0.55 * u_px + 0.008 * side;",
    "  float core = 1.0 - smoothstep(w - 0.75, w + 0.75, e);",
    "  float glow = 0.32 * exp(-e / (2.5 * u_px + 0.03 * side));",
    "  return core + glow;",
    "}",

    "void main() {",
    "  vec2 p = gl_FragCoord.xy - u_sun;",
    "  float r = max(length(p), 0.5);",
    // A slow, even breath of light: 1 on the beat, 0 between beats. It changes brightness only.
    // Moving the lattice with it would fight the outward flow and make the flow seem to stall.
    "  float pulse = 0.5 + 0.5 * cos(6.2832 * u_beat);",
    "  float lr = log(r / u_unit);",
    "  float th = atan(p.y, p.x);",
    "  th += 0.09 * sin(lr * 2.4 - u_wob);", // the acid wobble: the tunnel twists along its length

    // Lattice coordinates: a runs along a row, b counts rows outward.
    "  vec2 q = vec2(th / DTH + u_spin, lr / ROW - u_flow);",
    "  float a = q.x - 0.5 * q.y;",
    "  float b = q.y;",
    "  vec2 cell = floor(vec2(a, b));",
    "  vec2 f = vec2(a, b) - cell;",
    "  vec3 bc;",
    "  float flip;",
    "  if (f.x + f.y < 1.0) { bc = vec3(f.x, f.y, 1.0 - f.x - f.y); flip = 0.0; }",
    "  else { bc = vec3(1.0 - f.x, 1.0 - f.y, f.x + f.y - 1.0); flip = 1.0; }",

    "  vec3 id = vec3(mod(cell.x, COLS), mod(cell.y, WRAP), flip);",
    "  float seed = hash(id);",
    "  float side = r * DTH;", // side of a lattice triangle at this distance, px
    "  float vis = smoothstep(5.0, 16.0, side / u_px);", // too fine to draw close to the sun
    "  float strut = 0.0;",
    "  float pane = 0.0;",
    "  float depth = 0.0;",
    "  float path = 0.0;",
    "  for (int i = 0; i < 5; i++) {",
    "    float e = min(bc.x, min(bc.y, bc.z)) * side * 0.866;",
    "    strut = max(strut, vis * strutLight(e, side));",
    "    float open = smoothstep(44.0, 88.0, side / u_px);", // big enough to split?
    "    if (open <= 0.0) break;",
    "    vis *= open;",
    "    side *= 0.5;",
    "    if (bc.x > 0.5) { bc = vec3(2.0 * bc.x - 1.0, 2.0 * bc.y, 2.0 * bc.z); path = path * 3.0 + 1.0; }",
    "    else if (bc.y > 0.5) { bc = vec3(2.0 * bc.x, 2.0 * bc.y - 1.0, 2.0 * bc.z); path = path * 3.0 + 2.0; }",
    "    else if (bc.z > 0.5) { bc = vec3(2.0 * bc.x, 2.0 * bc.y, 2.0 * bc.z - 1.0); path = path * 3.0 + 3.0; }",
    "    else {",
    "      bc = 1.0 - 2.0 * bc;", // the middle triangle: a pane of glass
    "      e = min(bc.x, min(bc.y, bc.z)) * side * 0.866;",
    "      strut = max(strut, vis * strutLight(e, side));",
    "      pane = vis;",
    "      depth = float(i);",
    "      break;",
    "    }",
    "  }",

    // Colour: rows take turns through the palette, and a ripple of light travels outward on the beat.
    "  float ring = cell.y;",
    "  float pick = hash(vec3(path, seed * 61.0, depth));",
    "  vec3 paneHue = tint(ring + depth + floor(pick * 2.0));",
    "  float ripple = 0.5 + 0.5 * cos(PI * (cell.y + u_flow - u_beat));", // one ring every two rows, one pulse every two beats
    "  float held = smoothstep(0.55, 1.0, sin(6.2832 * (seed + pick) + u_beat * 0.3927));",
    "  float lit = clamp(0.85 * ripple * ripple * ripple + 0.6 * held, 0.0, 1.0);",
    "  float body = 0.6 + 0.4 * smoothstep(0.0, 0.3, min(bc.x, min(bc.y, bc.z)));",

    "  float d = r / u_unit;", // distance from the sun, in arch radii
    "  float dome = mix(0.55, 1.0, smoothstep(0.95, 1.4, d));", // quieter glass behind the title
    "  vec3 night = vec3(0.071, 0.031, 0.165);",
    "  vec3 col = mix(night, tint(ring), 0.05 + 0.07 * ripple);",
    "  col = mix(col, paneHue * (0.10 + 0.78 * lit) * body * dome * (1.0 + 0.12 * pulse), pane);",
    "  vec3 strutHue = mix(vec3(0.86, 1.0, 0.90), tint(ring + 1.0), 0.45);",
    "  col += strutHue * min(strut, 1.3) * (0.34 + 0.22 * ripple) * (1.0 + 0.10 * pulse);",

    // The sun at the foot of the arches, and its glow.
    "  col += vec3(1.0, 0.70, 0.08) * 0.8 * exp(-d * 2.6);",
    "  col = mix(col, vec3(1.0, 0.95, 0.45), smoothstep(0.2, 0.06, d));",
    "  col *= mix(1.0, 0.72, smoothstep(1.2, 4.5, d));", // the far sky is dimmer
    "  col *= mix(0.6, 1.0, smoothstep(-0.03, 0.03, p.y / u_unit));", // and so is everything below the horizon
    "  gl_FragColor = vec4(col, 1.0);",
    "}"
  ].join("\n");

  var gl = null;
  var uniforms = {};
  var scale = 1;
  var clock = 0; // seconds of animation played so far
  var last = 0;
  var frame = 0;
  var playing = false;

  function compile(type, source) {
    var shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(shader) || "shader failed to compile");
    }
    return shader;
  }

  function start() {
    gl = canvas.getContext("webgl", { alpha: false, antialias: false, depth: false, stencil: false });
    if (!gl) return false;
    var precision = gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT);
    if (!precision || precision.precision < 16) return false; // the lattice needs real floats

    var program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program) || "shader failed to link");
    }
    gl.useProgram(program);

    // One triangle that covers the whole canvas.
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    var position = gl.getAttribLocation(program, "a_pos");
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

    ["u_sun", "u_unit", "u_px", "u_flow", "u_spin", "u_beat", "u_wob", "u_hue"].forEach(function (name) {
      uniforms[name] = gl.getUniformLocation(program, name);
    });
    return true;
  }

  function fit() {
    var width = canvas.clientWidth;
    var height = canvas.clientHeight;
    if (!width || !height) return;
    scale = Math.min(window.devicePixelRatio || 1, MAX_SCALE, Math.sqrt(MAX_PIXELS / (width * height)));
    var w = Math.max(1, Math.round(width * scale));
    var h = Math.max(1, Math.round(height * scale));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      gl.viewport(0, 0, w, h);
    }
  }

  function draw() {
    if (!gl || gl.isContextLost()) return;
    // The sun sits where the title's arches meet the horizon, and scrolls with them.
    var box = arch.getBoundingClientRect();
    var sky = canvas.getBoundingClientRect();
    var beats = clock / BEAT;
    gl.uniform2f(
      uniforms.u_sun,
      (box.left + box.width / 2 - sky.left) * scale,
      canvas.height - (box.bottom - sky.top) * scale
    );
    gl.uniform1f(uniforms.u_unit, Math.max(box.width * ARCH_RADIUS, 40) * scale);
    gl.uniform1f(uniforms.u_px, scale);
    gl.uniform1f(uniforms.u_flow, (beats * ROWS_PER_BEAT) % WRAP);
    gl.uniform1f(uniforms.u_spin, (clock * 0.02) % COLS);
    gl.uniform1f(uniforms.u_beat, beats % 64);
    gl.uniform1f(uniforms.u_wob, (clock * 0.4) % (2 * Math.PI));
    gl.uniform1f(uniforms.u_hue, ((beats / HUE_BEATS) % 1) * 2 * Math.PI);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function tick(now) {
    frame = 0;
    if (!playing) return;
    // 60 frames a second at most, and half that once the title has scrolled out of sight
    // and the sky is only a glimmer behind the text.
    var gap = arch.getBoundingClientRect().bottom < 0 ? 30 : 15;
    if (now - last >= gap) {
      clock += Math.min((now - last) / 1000, 0.1) * SPEED;
      last = now;
      draw();
    }
    frame = requestAnimationFrame(tick);
  }

  function still() {
    // Paused: redraw only when the page moves or changes size.
    if (playing || frame) return;
    frame = requestAnimationFrame(function () {
      frame = 0;
      draw();
    });
  }

  function play(on) {
    playing = on;
    if (toggle) toggle.textContent = on ? "Pause animation" : "Play animation";
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    if (on && !document.hidden) {
      last = performance.now();
      frame = requestAnimationFrame(tick);
    } else {
      still();
    }
  }

  try {
    if (!start()) return;
  } catch (error) {
    if (window.console) console.warn("Hoop house rave: no fractal sky.", error);
    return;
  }

  // Start somewhere the lattice is already in full flow, for people who see a single still.
  clock = BEAT * 6.5;
  fit();
  root.classList.add("rave--live");
  if (toggle) {
    toggle.hidden = false;
    toggle.addEventListener("click", function () {
      play(!playing);
    });
  }

  window.addEventListener("resize", function () {
    fit();
    still();
  });
  window.addEventListener("scroll", still, { passive: true });
  document.addEventListener("visibilitychange", function () {
    if (playing) play(true);
  });
  canvas.addEventListener("webglcontextlost", function (event) {
    event.preventDefault();
    root.classList.remove("rave--live");
  });
  canvas.addEventListener("webglcontextrestored", function () {
    try {
      if (start()) {
        fit();
        root.classList.add("rave--live");
        play(playing);
      }
    } catch (error) {
      /* keep the still backdrop */
    }
  });

  // The title can move after the first paint (fonts, images); keep the still frame honest.
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(still);
  window.addEventListener("load", still);

  // Plays from the start for everyone, slowly; the button pauses it.
  play(true);
})();
