const VERTEX_SHADER = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;

uniform sampler2D u_tex0;
uniform sampler2D u_tex1;
uniform sampler2D u_tex2;
uniform sampler2D u_tex3;
uniform sampler2D u_tex4;
uniform float u_gain0;
uniform float u_gain1;
uniform float u_gain2;
uniform float u_gain3;
uniform float u_gain4;
uniform int u_count;
uniform float u_sigma;
uniform float u_mirror;

in vec2 v_uv;
out vec4 fragColor;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

vec3 toLinear(vec3 c) {
  return pow(c, vec3(2.2));
}

vec3 toSRGB(vec3 c) {
  return pow(max(c, vec3(0.0)), vec3(1.0 / 2.2));
}

vec3 aces(vec3 x) {
  const float a = 2.51;
  const float b = 0.03;
  const float c = 2.43;
  const float d = 0.59;
  const float e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

vec3 fetch(int i, vec2 uv) {
  if (i == 0) return texture(u_tex0, uv).rgb;
  if (i == 1) return texture(u_tex1, uv).rgb;
  if (i == 2) return texture(u_tex2, uv).rgb;
  if (i == 3) return texture(u_tex3, uv).rgb;
  return texture(u_tex4, uv).rgb;
}

float gainAt(int i) {
  if (i == 0) return u_gain0;
  if (i == 1) return u_gain1;
  if (i == 2) return u_gain2;
  if (i == 3) return u_gain3;
  return u_gain4;
}

void main() {
  vec2 uv = v_uv;
  if (u_mirror > 0.5) uv.x = 1.0 - uv.x;

  vec3 accumulated = vec3(0.0);
  float weightSum = 0.0;

  for (int i = 0; i < 5; i++) {
    if (i >= u_count) break;
    vec3 sampleColor = min(toLinear(fetch(i, uv)) * gainAt(i), vec3(1.0));
    float l = clamp(luminance(sampleColor), 0.0, 1.0);
    float wellExposed = exp(-pow((l - 0.22) / u_sigma, 2.0));
    float weight = wellExposed / (0.12 + l);
    accumulated += sampleColor * weight;
    weightSum += weight;
  }

  vec3 merged = accumulated / max(weightSum, 0.0001);

  vec2 texel = 1.0 / vec2(textureSize(u_tex0, 0));
  vec3 center = toLinear(fetch(0, uv));
  vec3 blur = (
    toLinear(fetch(0, uv + vec2(texel.x, 0.0))) +
    toLinear(fetch(0, uv - vec2(texel.x, 0.0))) +
    toLinear(fetch(0, uv + vec2(0.0, texel.y))) +
    toLinear(fetch(0, uv - vec2(0.0, texel.y)))
  ) * 0.25;
  merged = max(merged + (center - blur) * 0.12, vec3(0.0));

  float luma = luminance(merged);
  merged = mix(vec3(luma), merged, 0.96);

  vec3 graded = aces(merged * 1.12);
  graded = clamp((graded - 0.012) / 0.988, 0.0, 1.0);

  // Levanta las sombras sin levantar el negro: recupera detalle en ropa,
  // cabello y fondos oscuros sin dejar la imagen grisácea.
  float shadow = pow(1.0 - clamp(luminance(graded), 0.0, 1.0), 3.0);
  graded += vec3(0.020) * shadow;

  graded = clamp((graded - 0.5) * 1.02 + 0.5, 0.0, 1.0);
  fragColor = vec4(toSRGB(clamp(graded, 0.0, 1.0)), 1.0);
}`;

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const message = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Error compilando shader: ${message}`);
  }
  return shader;
}

export class HdrFuser {
  constructor() {
    this.canvas = null;
    this.gl = null;
    this.program = null;
    this.uniforms = {};
  }

  init(width, height) {
    this.destroy();
    this.canvas = document.createElement('canvas');
    this.canvas.width = width;
    this.canvas.height = height;
    this.gl = this.canvas.getContext('webgl2', {
      preserveDrawingBuffer: true,
      premultipliedAlpha: false,
      alpha: false
    });
    if (!this.gl) throw new Error('WebGL2 no disponible en este dispositivo');

    const gl = this.gl;
    const vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    const fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    this.program = gl.createProgram();
    gl.attachShader(this.program, vertex);
    gl.attachShader(this.program, fragment);
    gl.linkProgram(this.program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(this.program, gl.LINK_STATUS)) {
      throw new Error(`Error enlazando programa GL: ${gl.getProgramInfoLog(this.program)}`);
    }

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW
    );
    const position = gl.getAttribLocation(this.program, 'a_pos');
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

    const names = [
      'u_tex0', 'u_tex1', 'u_tex2', 'u_tex3', 'u_tex4',
      'u_gain0', 'u_gain1', 'u_gain2', 'u_gain3', 'u_gain4',
      'u_count', 'u_sigma', 'u_mirror'
    ];
    for (const name of names) this.uniforms[name] = gl.getUniformLocation(this.program, name);
  }

  fuse(frames, gains, { sigma = 0.20, mirror = false } = {}) {
    if (!this.gl || !this.canvas) throw new Error('HdrFuser no inicializado');
    if (frames.length === 0 || frames.length > 5) throw new Error('Se requieren entre 1 y 5 fotogramas');

    const gl = this.gl;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.useProgram(this.program);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);

    const textures = [];
    for (let i = 0; i < frames.length; i++) {
      const texture = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frames[i]);
      gl.uniform1i(this.uniforms[`u_tex${i}`], i);
      gl.uniform1f(this.uniforms[`u_gain${i}`], gains[i] ?? 1);
      textures.push(texture);
    }

    gl.uniform1i(this.uniforms.u_count, frames.length);
    gl.uniform1f(this.uniforms.u_sigma, sigma);
    gl.uniform1f(this.uniforms.u_mirror, mirror ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    for (const texture of textures) gl.deleteTexture(texture);
    return this.canvas;
  }

  destroy() {
    if (this.program && this.gl) this.gl.deleteProgram(this.program);
    this.program = null;
    this.gl = null;
    this.canvas = null;
    this.uniforms = {};
  }
}
