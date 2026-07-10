/* ============================================================================
   NEON HEART PARTICLE ANIMATION
   Pure Three.js (r128) + custom GLSL ShaderMaterial.
   Organized into small utility helpers + a ParticleField builder + a single
   App class that owns the scene, render loop and all user interaction.
   ============================================================================ */

'use strict';

/* ----------------------------------------------------------------------------
   1. CONFIGURATION
   -------------------------------------------------------------------------- */
const CONFIG = {
  // Particle counts are reduced automatically on small / low-power screens,
  // but never fall below the 5000-particle minimum required by the brief.
  desktop: { outline: 3000, fill: 3000, ambient: 2500 }, // total 8500
  mobile:  { outline: 2000, fill: 2000, ambient: 1200 }, // total 5200
  mobileBreakpoint: 700,

  heartScale: 1.05,          // world-space scale of the raw parametric heart
  drawDurationMs: 4200,      // time for the heart to fully "draw" itself
  explodeOutMs: 800,         // explosion outward duration
  explodeBackMs: 1400,       // reform duration
  cameraZ: 62,
  fov: 55,

  // Required neon color loop (also palette #0):
  palettes: [
    // 0. Default required loop: Green -> Cyan -> Blue -> Purple -> Pink -> Red -> Orange -> Yellow -> (loops to Green)
    ['#39ff88', '#00eaff', '#0080ff', '#8a2be2', '#ff2fd6', '#ff2050', '#ff8c00', '#ffe600'],
    // 1. Cool / icy variant
    ['#00fff2', '#00c8ff', '#3a7bff', '#7a5cff', '#c86bff', '#00fff2', '#39c7ff', '#00ffa8'],
    // 2. Warm / fire variant
    ['#ffe600', '#ff8c00', '#ff3d00', '#ff0055', '#ff00aa', '#ff5f6d', '#ffc371', '#ff8c00'],
    // 3. Synthwave / magenta-purple variant
    ['#ff00d4', '#c400ff', '#7a00ff', '#3a00ff', '#00e5ff', '#ff00d4', '#a100ff', '#ff4dd8']
  ],
  colorSegmentMs: 2200,     // time to blend from one key color to the next

  sizeMultipliers: [1.0, 1.7, 0.6], // cycled by SPACEBAR

  outlineSize: [2.2, 3.0],
  fillSize: [1.3, 2.0],
  ambientSize: [0.8, 2.3],

  outlineBrightness: 1.0,
  fillBrightness: 0.62,
  ambientBrightnessRange: [0.28, 0.5]
};

/* ----------------------------------------------------------------------------
   2. MATH / GEOMETRY UTILITIES
   -------------------------------------------------------------------------- */
const Utils = {
  /** Parametric heart curve. Returns {x, y} in world units for angle t. */
  heartPoint(t, scale) {
    const x = 16 * Math.pow(Math.sin(t), 3);
    const y =
      13 * Math.cos(t) -
      5 * Math.cos(2 * t) -
      2 * Math.cos(3 * t) -
      Math.cos(4 * t);
    return { x: x * scale, y: y * scale };
  },

  randRange(min, max) {
    return min + Math.random() * (max - min);
  },

  /** Smoothstep-eased random used for slightly nicer distributions. */
  randBiased() {
    return Math.pow(Math.random(), 0.65);
  },

  hexToThreeColor(hex) {
    return new THREE.Color(hex);
  }
};

/* ----------------------------------------------------------------------------
   3. GLOW TEXTURE (procedural, no external image assets)
   -------------------------------------------------------------------------- */
function createGlowTexture() {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  const gradient = ctx.createRadialGradient(
    size / 2, size / 2, 0,
    size / 2, size / 2, size / 2
  );
  gradient.addColorStop(0.0, 'rgba(255,255,255,1)');
  gradient.addColorStop(0.2, 'rgba(255,255,255,0.9)');
  gradient.addColorStop(0.4, 'rgba(255,255,255,0.35)');
  gradient.addColorStop(1.0, 'rgba(255,255,255,0)');

  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, size, size);

  const texture = new THREE.CanvasTexture(canvas);
  texture.needsUpdate = true;
  return texture;
}

/* ----------------------------------------------------------------------------
   4. SHADERS
   -------------------------------------------------------------------------- */
const VERTEX_SHADER = `
  attribute float aSize;
  attribute float aBrightness;
  attribute float aProgress;     // draw-in threshold (0..1). -1 => always visible.
  attribute vec3  aExplodeOffset;
  attribute float aPhase;
  attribute float aFreq;
  attribute float aFloat;

  uniform float uTime;
  uniform float uDrawProgress;
  uniform float uExplodeProgress;
  uniform float uSizeMultiplier;
  uniform float uPixelRatio;

  varying vec3  vColor;
  varying float vAlpha;

  uniform vec3 uColor;

  void main() {
    // Idle floating / breathing jitter, unique per particle via phase & freq.
    float t = uTime * aFreq + aPhase;
    vec3 pos = position;
    pos.x += sin(t) * aFloat;
    pos.y += cos(t * 1.3) * aFloat;
    pos.z += sin(t * 0.7) * aFloat;

    // Explosion displacement.
    pos += aExplodeOffset * uExplodeProgress;

    // Draw-in reveal: particle fades/scales in once uDrawProgress crosses
    // its individually assigned threshold. aProgress < 0 means "always on".
    float appear;
    if (aProgress < 0.0) {
      appear = 1.0;
    } else {
      appear = smoothstep(aProgress - 0.06, aProgress, uDrawProgress);
    }

    vAlpha = appear;
    vColor = uColor * aBrightness;

    vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
    float dist = max(8.0, -mvPosition.z);
    gl_PointSize = aSize * uSizeMultiplier * appear * uPixelRatio * (340.0 / dist);
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const FRAGMENT_SHADER = `
  precision mediump float;
  uniform sampler2D uTexture;
  varying vec3 vColor;
  varying float vAlpha;

  void main() {
    vec4 tex = texture2D(uTexture, gl_PointCoord);
    float a = tex.a * vAlpha;
    if (a < 0.01) discard;
    gl_FragColor = vec4(vColor, a);
  }
`;

/* ----------------------------------------------------------------------------
   5. PARTICLE FIELD BUILDER
   Builds one combined BufferGeometry containing:
     - heart OUTLINE particles (traced progressively along the curve)
     - heart FILL particles (interior glow, fills in shortly after outline)
     - AMBIENT particles floating freely around the heart
   -------------------------------------------------------------------------- */
class ParticleField {
  constructor(counts, scale) {
    this.counts = counts;
    this.scale = scale;
    this.total = counts.outline + counts.fill + counts.ambient;
    this._build();
  }

  _build() {
    const total = this.total;
    const positions = new Float32Array(total * 3);
    const sizes = new Float32Array(total);
    const brightness = new Float32Array(total);
    const progress = new Float32Array(total);
    const explodeOffset = new Float32Array(total * 3);
    const phase = new Float32Array(total);
    const freq = new Float32Array(total);
    const floatAmp = new Float32Array(total);

    let idx = 0;

    // --- OUTLINE ---------------------------------------------------------
    const outlineCount = this.counts.outline;
    for (let i = 0; i < outlineCount; i++) {
      const t = (i / outlineCount) * Math.PI * 2;
      const p = Utils.heartPoint(t, this.scale);
      const jitter = 0.18;

      this._writeParticle(idx, {
        x: p.x + Utils.randRange(-jitter, jitter),
        y: p.y + Utils.randRange(-jitter, jitter),
        z: Utils.randRange(-1.4, 1.4),
        size: Utils.randRange(CONFIG.outlineSize[0], CONFIG.outlineSize[1]),
        brightness: CONFIG.outlineBrightness * Utils.randRange(0.85, 1.0),
        // outline draws across the first 70% of the total draw timeline
        progressThreshold: (i / outlineCount) * 0.7,
        explodeMag: Utils.randRange(14, 34),
        phase: Utils.randRange(0, Math.PI * 2),
        freq: Utils.randRange(0.25, 0.6),
        floatAmp: Utils.randRange(0.12, 0.35)
      }, positions, sizes, brightness, progress, explodeOffset, phase, freq, floatAmp);
      idx++;
    }

    // --- FILL --------------------------------------------------------------
    const fillCount = this.counts.fill;
    for (let i = 0; i < fillCount; i++) {
      const t = Math.random() * Math.PI * 2;
      const boundary = Utils.heartPoint(t, this.scale);
      const r = Math.sqrt(Math.random()); // bias towards interior, roughly uniform area
      const x = boundary.x * r;
      const y = boundary.y * r + (1 - r) * (-2.0 * this.scale); // pull slightly toward visual center

      this._writeParticle(idx, {
        x: x + Utils.randRange(-0.15, 0.15),
        y: y + Utils.randRange(-0.15, 0.15),
        z: Utils.randRange(-1.8, 1.8),
        size: Utils.randRange(CONFIG.fillSize[0], CONFIG.fillSize[1]),
        brightness: CONFIG.fillBrightness * Utils.randRange(0.75, 1.05),
        // fill particles appear across the 25%-100% window, in random order
        progressThreshold: 0.25 + Math.random() * 0.75,
        explodeMag: Utils.randRange(10, 28),
        phase: Utils.randRange(0, Math.PI * 2),
        freq: Utils.randRange(0.2, 0.5),
        floatAmp: Utils.randRange(0.1, 0.3)
      }, positions, sizes, brightness, progress, explodeOffset, phase, freq, floatAmp);
      idx++;
    }

    // --- AMBIENT (floating background particles) ---------------------------
    const ambientCount = this.counts.ambient;
    for (let i = 0; i < ambientCount; i++) {
      const radius = Utils.randRange(22, 55);
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(Utils.randRange(-1, 1));
      const x = radius * Math.sin(phi) * Math.cos(theta);
      const y = radius * Math.sin(phi) * Math.sin(theta) * 0.75;
      const z = radius * Math.cos(phi) * 0.6 - 6;

      this._writeParticle(idx, {
        x, y, z,
        size: Utils.randRange(CONFIG.ambientSize[0], CONFIG.ambientSize[1]),
        brightness: Utils.randRange(CONFIG.ambientBrightnessRange[0], CONFIG.ambientBrightnessRange[1]),
        progressThreshold: -1, // always visible
        explodeMag: Utils.randRange(4, 14),
        phase: Utils.randRange(0, Math.PI * 2),
        freq: Utils.randRange(0.05, 0.18),
        floatAmp: Utils.randRange(1.4, 4.2)
      }, positions, sizes, brightness, progress, explodeOffset, phase, freq, floatAmp);
      idx++;
    }

    // --- Assemble BufferGeometry --------------------------------------------
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
    geometry.setAttribute('aBrightness', new THREE.BufferAttribute(brightness, 1));
    geometry.setAttribute('aProgress', new THREE.BufferAttribute(progress, 1));
    geometry.setAttribute('aExplodeOffset', new THREE.BufferAttribute(explodeOffset, 3));
    geometry.setAttribute('aPhase', new THREE.BufferAttribute(phase, 1));
    geometry.setAttribute('aFreq', new THREE.BufferAttribute(freq, 1));
    geometry.setAttribute('aFloat', new THREE.BufferAttribute(floatAmp, 1));

    this.geometry = geometry;
  }

  _writeParticle(i, p, positions, sizes, brightness, progress, explodeOffset, phase, freq, floatAmp) {
    positions[i * 3] = p.x;
    positions[i * 3 + 1] = p.y;
    positions[i * 3 + 2] = p.z;

    sizes[i] = p.size;
    brightness[i] = p.brightness;
    progress[i] = p.progressThreshold;

    // Random outward direction scaled by per-particle magnitude for the
    // double-click "explosion" effect.
    const dir = new THREE.Vector3(
      Utils.randRange(-1, 1),
      Utils.randRange(-1, 1),
      Utils.randRange(-1, 1)
    ).normalize().multiplyScalar(p.explodeMag);

    explodeOffset[i * 3] = dir.x;
    explodeOffset[i * 3 + 1] = dir.y;
    explodeOffset[i * 3 + 2] = dir.z;

    phase[i] = p.phase;
    freq[i] = p.freq;
    floatAmp[i] = p.floatAmp;
  }
}

/* ----------------------------------------------------------------------------
   6. COLOR CYCLER
   Smoothly loops through a palette's key colors forever.
   -------------------------------------------------------------------------- */
class ColorCycler {
  constructor(paletteHexArray) {
    this.setPalette(paletteHexArray);
    this._out = new THREE.Color();
  }

  setPalette(paletteHexArray) {
    this.colors = paletteHexArray.map(Utils.hexToThreeColor);
  }

  /** elapsedMs: total elapsed time in ms, free-running (never reset). */
  getColor(elapsedMs) {
    const segCount = this.colors.length; // loops last -> first
    const segDur = CONFIG.colorSegmentMs;
    const cycleDur = segDur * segCount;
    const localT = elapsedMs % cycleDur;
    const segIndex = Math.floor(localT / segDur);
    const segFrac = (localT % segDur) / segDur;
    const eased = segFrac * segFrac * (3 - 2 * segFrac); // smoothstep

    const a = this.colors[segIndex];
    const b = this.colors[(segIndex + 1) % segCount];

    this._out.copy(a).lerp(b, eased);
    return this._out;
  }
}

/* ----------------------------------------------------------------------------
   7. MAIN APPLICATION
   -------------------------------------------------------------------------- */
class NeonHeartApp {
  constructor() {
    this.container = document.getElementById('canvas-container');
    this.loader = document.getElementById('loader');

    this.clock = new THREE.Clock();
    this.mouse = { x: 0, y: 0 };
    this.targetRotation = { x: 0, y: 0 };
    this.currentRotation = { x: 0, y: 0 };

    this.paletteIndex = 0;
    this.sizeIndex = 0;

    this.drawStartTime = performance.now();
    this.isExploded = false;
    this.explodeState = 'idle'; // 'idle' | 'out' | 'back'
    this.explodeStartTime = 0;

    this._lastTapTime = 0; // for mobile double-tap detection

    this._init();
  }

  _init() {
    this._buildRenderer();
    this._buildScene();
    this._buildParticles();
    this._bindEvents();
    this._hideLoaderSoon();
    this._animate = this._animate.bind(this);
    requestAnimationFrame(this._animate);
  }

  _buildRenderer() {
    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance'
    });
    renderer.setClearColor(0x000000, 1);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(window.innerWidth, window.innerHeight);
    this.container.appendChild(renderer.domElement);
    this.renderer = renderer;
  }

  _buildScene() {
    this.scene = new THREE.Scene();

    const aspect = window.innerWidth / window.innerHeight;
    this.camera = new THREE.PerspectiveCamera(CONFIG.fov, aspect, 0.1, 400);
    this.camera.position.set(0, 0, CONFIG.cameraZ);

    // Group used purely so mouse parallax can rotate the whole scene subtly.
    this.rig = new THREE.Group();
    this.scene.add(this.rig);
  }

  _isMobile() {
    return window.innerWidth < CONFIG.mobileBreakpoint;
  }

  _buildParticles() {
    const counts = this._isMobile() ? CONFIG.mobile : CONFIG.desktop;
    this.field = new ParticleField(counts, CONFIG.heartScale);
    this.colorCycler = new ColorCycler(CONFIG.palettes[this.paletteIndex]);

    this.uniforms = {
      uTime: { value: 0 },
      uDrawProgress: { value: 0 },
      uExplodeProgress: { value: 0 },
      uSizeMultiplier: { value: CONFIG.sizeMultipliers[this.sizeIndex] },
      uPixelRatio: { value: Math.min(window.devicePixelRatio || 1, 2) },
      uColor: { value: new THREE.Color('#39ff88') },
      uTexture: { value: createGlowTexture() }
    };

    this.material = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: THREE.AdditiveBlending
    });

    this.points = new THREE.Points(this.field.geometry, this.material);
    this._applyResponsiveScale();
    this.rig.add(this.points);
  }

  _applyResponsiveScale() {
    // Slightly shrink the heart on narrow viewports so it always fits.
    const w = window.innerWidth;
    let s = 1.0;
    if (w < 420) s = 0.62;
    else if (w < 700) s = 0.78;
    else if (w < 1000) s = 0.92;
    this.points.scale.setScalar(s);
  }

  /* ------------------------------ Events -------------------------------- */
  _bindEvents() {
    window.addEventListener('resize', () => this._onResize());

    window.addEventListener('mousemove', (e) => this._onPointerMove(e.clientX, e.clientY));
    window.addEventListener('touchmove', (e) => {
      if (e.touches && e.touches.length > 0) {
        this._onPointerMove(e.touches[0].clientX, e.touches[0].clientY);
      }
    }, { passive: true });

    window.addEventListener('dblclick', () => this._toggleExplosion());

    // Manual double-tap detection for touch devices.
    window.addEventListener('touchend', () => {
      const now = performance.now();
      if (now - this._lastTapTime < 320) {
        this._toggleExplosion();
      }
      this._lastTapTime = now;
    });

    window.addEventListener('keydown', (e) => this._onKeyDown(e));
  }

  _onPointerMove(clientX, clientY) {
    this.mouse.x = (clientX / window.innerWidth) * 2 - 1;
    this.mouse.y = (clientY / window.innerHeight) * 2 - 1;
    this.targetRotation.y = this.mouse.x * 0.35;
    this.targetRotation.x = this.mouse.y * 0.22;
  }

  _onResize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.uniforms.uPixelRatio.value = Math.min(window.devicePixelRatio || 1, 2);
    this._applyResponsiveScale();

    // Rebuild particle counts if crossing the mobile/desktop breakpoint,
    // keeping performance sensible after e.g. a device rotation.
    const wantsMobileCounts = this._isMobile();
    const hasMobileCounts = this.field.counts === CONFIG.mobile;
    if (wantsMobileCounts !== hasMobileCounts) {
      this.rig.remove(this.points);
      this.points.geometry.dispose();
      this._buildParticles();
    }
  }

  _onKeyDown(e) {
    if (e.code === 'Space') {
      e.preventDefault();
      this._cycleSize();
    } else if (e.key === 'c' || e.key === 'C') {
      this._cyclePalette();
    } else if (e.key === 'r' || e.key === 'R') {
      this._restartDraw();
    }
  }

  /* ---------------------------- Interactions ------------------------------ */
  _cycleSize() {
    this.sizeIndex = (this.sizeIndex + 1) % CONFIG.sizeMultipliers.length;
    this.uniforms.uSizeMultiplier.value = CONFIG.sizeMultipliers[this.sizeIndex];
  }

  _cyclePalette() {
    this.paletteIndex = (this.paletteIndex + 1) % CONFIG.palettes.length;
    this.colorCycler.setPalette(CONFIG.palettes[this.paletteIndex]);
  }

  _restartDraw() {
    this.drawStartTime = performance.now();
    this.uniforms.uDrawProgress.value = 0;
    // Also cancel any in-progress explosion so the redraw reads cleanly.
    this.isExploded = false;
    this.explodeState = 'idle';
    this.uniforms.uExplodeProgress.value = 0;
  }

  _toggleExplosion() {
    if (this.explodeState === 'out' || this.explodeState === 'back') return; // debounce mid-animation
    this.explodeStartTime = performance.now();
    if (!this.isExploded) {
      this.explodeState = 'out';
    } else {
      this.explodeState = 'back';
    }
    this.isExploded = !this.isExploded;
  }

  _updateExplosion(now) {
    if (this.explodeState === 'idle') return;

    const elapsed = now - this.explodeStartTime;
    if (this.explodeState === 'out') {
      const t = Math.min(1, elapsed / CONFIG.explodeOutMs);
      const eased = 1 - Math.pow(1 - t, 3); // ease-out cubic
      this.uniforms.uExplodeProgress.value = eased;
      if (t >= 1) this.explodeState = 'holding-out';
    } else if (this.explodeState === 'holding-out') {
      // brief hold could go here; we transition straight through in this build
      this.explodeState = 'idle';
    } else if (this.explodeState === 'back') {
      const t = Math.min(1, elapsed / CONFIG.explodeBackMs);
      const eased = t * t * (3 - 2 * t); // smoothstep ease-in-out
      this.uniforms.uExplodeProgress.value = 1 - eased;
      if (t >= 1) this.explodeState = 'idle';
    }
  }

  _updateDrawProgress(now) {
    const elapsed = now - this.drawStartTime;
    const t = Math.min(1, elapsed / CONFIG.drawDurationMs);
    // ease-out for a smooth "settle" as the heart completes
    const eased = 1 - Math.pow(1 - t, 2);
    this.uniforms.uDrawProgress.value = eased;
  }

  _updateParallax() {
    // Simple critically-damped lerp toward target rotation for smooth motion.
    this.currentRotation.x += (this.targetRotation.x - this.currentRotation.x) * 0.05;
    this.currentRotation.y += (this.targetRotation.y - this.currentRotation.y) * 0.05;
    this.rig.rotation.x = this.currentRotation.x;
    this.rig.rotation.y = this.currentRotation.y;
  }

  _hideLoaderSoon() {
    setTimeout(() => {
      this.loader.classList.add('hidden');
    }, 900);
  }

  /* ------------------------------ Main loop -------------------------------- */
  _animate() {
    requestAnimationFrame(this._animate);

    const now = performance.now();
    const elapsedTotal = this.clock.getElapsedTime();

    this.uniforms.uTime.value = elapsedTotal;
    this.uniforms.uColor.value.copy(this.colorCycler.getColor(now));

    this._updateDrawProgress(now);
    this._updateExplosion(now);
    this._updateParallax();

    // Very slow ambient auto-rotation so the piece never feels static,
    // layered underneath the mouse-driven parallax.
    this.points.rotation.y += 0.0009;

    this.renderer.render(this.scene, this.camera);
  }
}

/* ----------------------------------------------------------------------------
   8. BOOTSTRAP
   -------------------------------------------------------------------------- */
window.addEventListener('DOMContentLoaded', () => {
  new NeonHeartApp();
});
