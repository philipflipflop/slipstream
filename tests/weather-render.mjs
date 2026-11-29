// Run with the dev server on 127.0.0.1:4175 and CHROME_PATH pointing to Chromium.
// A disposable headless browser exercises the actual materials, cameras and replay UI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const browser = process.env.CHROME_PATH;
if (!browser) throw Error('Set CHROME_PATH to a Chromium executable.');
const origin = process.env.SIM_ORIGIN ?? 'http://127.0.0.1:4175';
const uhd = process.argv.includes('--uhd');
const desktop = uhd || process.argv.includes('--desktop');
const motion = process.argv.includes('--motion');
const survey = process.argv.includes('--survey');
const wings = process.argv.includes('--wings');
const bank = process.argv.includes('--bank');
const nativeGpu = desktop || motion || survey || wings || bank || process.argv.includes('--native-gpu');
const profile = await mkdtemp(path.join(tmpdir(), 'slipstream-weather-'));
const proc = spawn(browser, ['--headless', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
  '--user-data-dir=' + profile, '--window-size=880,540', ...(nativeGpu ? [] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']),
  '--disable-background-networking', '--no-first-run', 'about:blank'], { windowsHide: true, stdio: ['ignore','ignore','pipe'] });
let diagnostics = '';
proc.stderr.on('data', data => { diagnostics = (diagnostics + data).slice(-3000); });
let ws;
let active = false;
const errors = [];
try {
  let port;
  for (let i = 0; i < 200 && !port; i++) {
    if (proc.exitCode !== null) throw Error('Chromium exited during launch (' + proc.exitCode + ')');
    port = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0];
    if (!port) await delay(100);
  }
  const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
  const pending = new Map();
  ws.onclose = () => {
    for (const job of pending.values()) job.reject(Error('Browser disconnected. ' + diagnostics));
    pending.clear();
  };
  let id = 0;
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(Error(msg.error.message)); else resolve(msg.result);
    } else if (active && msg.method === 'Runtime.exceptionThrown') {
      errors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
    } else if (active && msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      errors.push(msg.params.args.map(x => x.value ?? x.description).join(' ').slice(0, 1200));
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const seq=++id;
    const timeout=setTimeout(()=>{
      pending.delete(seq);
      reject(Error('Browser timed out during '+method+' '+(params.expression??'').slice(0,140)));
    },120000);
    pending.set(seq, {
      resolve:value=>{clearTimeout(timeout);resolve(value);},
      reject:error=>{clearTimeout(timeout);reject(error);},
    });
    ws.send(JSON.stringify({ id:seq, method, params }));
  });
  async function evaluate(expression) {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
  await send('Runtime.enable');
  await send('Page.enable');
  if (process.argv.includes('--rgba8')) {
    await send('Page.addScriptToEvaluateOnNewDocument',{source:`{
      const proto=WebGL2RenderingContext.prototype,get=proto.getExtension;
      proto.getExtension=function(name) {
        return name==='EXT_color_buffer_float' ? null : get.call(this,name);
      };
    }`});
  }
  await mkdir('.test-build/weather', { recursive: true });
  const capture = async name => {
    const img = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile('.test-build/weather/' + name + '.png', Buffer.from(img.data, 'base64'));
  };
  if (desktop) await send('Emulation.setDeviceMetricsOverride', { width:uhd ? 3840 : 1920, height:uhd ? 2160 : 1080, deviceScaleFactor:1, mobile:false });
  if (motion || survey || wings || bank) {
    await send('Emulation.setDeviceMetricsOverride', { width:874,height:402,deviceScaleFactor:3,mobile:true });
    await send('Emulation.setTouchEmulationEnabled', {enabled:true,maxTouchPoints:5});
  }
  let clearReference;
  const quality = process.argv.find(arg=>arg.startsWith('--quality='))?.split('=')[1] ?? 'medium';
  assert.ok(['low','medium','high'].includes(quality));
  for (const args of bank ? ['rain','fair'].map(wx=>[wx,quality,'cockpit']) : wings ? ['clear','fair'].map(wx=>[wx,quality,'chase']) : (desktop || motion || survey) ? ['clear','fair','rain','overcast','broken','fog'].map(wx => [wx,quality,'cockpit']) : [
    ['fog', 'medium', 'cockpit'], ['fog', 'low', 'chase'], ['fair', 'medium', 'chase'],
    ['broken', 'low', 'chase'], ['rain', 'medium', 'cockpit'], ['overcast', 'low', 'cockpit'], ['clear', 'low', 'chase'],
  ]) {
    const [wx, q, cam] = args;
    if (process.env.TEST_WEATHER && wx !== process.env.TEST_WEATHER) continue;
    const timeOfDay = wx === 'fog' ? 'dawn' : 'day';
    active = true;
    const flight = survey || wings ? '&ff=50&ap=1&alt=6096' : motion || bank ? '&ff=50&ap=1&alt=' + (wx==='fog' ? 460 : 3600) : '&mode=approach';
    await send('Page.navigate', { url: origin + '/?autofly=1' + flight + '&ac=' + (wings?'vector':'skylark') + '&tod=' + timeOfDay + '&world=archipelago&seed=1&wind=035,3&wx=' + wx + '&q=' + q + '&cam=' + cam + (q === 'low' ? '&touch=1' : '') });
    const deadline = Date.now() + 90000;
    let ready;
    while (!ready && Date.now() < deadline) {
      if (errors.length) throw Error(errors.join('\n'));
      ready = await evaluate("window.__sim?.state === 'flying' && document.title.includes('gnd=')").catch(() => false);
      if (!ready) await delay(200);
    }
    assert.ok(ready, 'Game reached Final Approach in ' + wx);
    if (bank) {
      const result=await evaluate(`(() => {
        const g=window.__sim, r=g.renderer, cam=g.flightCam.camera, gl=r.getContext();
        r.setAnimationLoop(null);
        const deck=g.deck, size=deck.faceSize;
        const stats=[];
        deck.setTime(0,0,0);
        for (const ratio of [2,1.68,1]) {
          r.setPixelRatio(ratio);
          const w=gl.drawingBufferWidth,h=gl.drawingBufferHeight;
          for (const y of (g.wx.id==='fair' ? [1000,3048,3810,4572] : [3048,3810,4572])) {
            const read=face=>{
              deck.faceSize=deck.uniforms.wxFaceSize.value=face;
              deck.prepare(r,cam);r.render(g.scene,cam);
              const pixels=new Uint8Array(w*h*4);
              gl.readPixels(0,0,w,h,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
              return pixels;
            };
            // Adding one column and row shifts the sampling lattice nearly half
            // a texel near face centres. The camera, terrain and sky are identical.
            let squares=0,n=0,bad=0;
            const hist=new Uint32Array(256);
            // At 12,500 ft fly forward at 120 m/s while rolling through
            // 34–42 degrees. Sample the same path on both weather lattices.
            const frames=y===3810 ? 8 : 1;
            for (let frame=0;frame<frames;frame++) {
              cam.position.set(-700+1.4*frame,y,2800-3.75*frame);
              cam.lookAt(cam.position.x+1120,y+(y<2000?320:-540),cam.position.z-3000);
              cam.rotateZ(0.59+0.02*frame);
              g.sky.update(cam.position);g.water.update(0,cam.position);
              deck.update(cam,18000,72000);
              const a=read(size),b=read(size+1);
              for(let i=1;i<a.length;i+=12) {
                const e=Math.abs(a[i]-b[i]);
                hist[e]++;squares+=e*e;if(e>=5) bad++;n++;
              }
            }
            let p999=0,total=hist[0];while(total<n*.999) total+=hist[++p999];
            stats.push({y,ratio,rms:+Math.sqrt(squares/n).toFixed(3),p999,over4per10k:Math.round(10000*bad/n)});
          }
        }
        return stats;
      })()`);
      console.log('Bank sampling',wx,q,JSON.stringify(result));
      // At Medium the original Rain had 387–458 changed pixels per 10,000
      // and 28–31 levels at p99.9, at both full and half main resolution.
      if (q==='medium') for (const sample of result) {
        assert.ok(sample.p999<=12 && sample.over4per10k<85, 'cloud-grid aliasing: '+JSON.stringify(sample));
      }
      assert.deepEqual(errors,[]);continue;
    }
    if (wings) {
      const stats=await evaluate(`(() => {
        const g=window.__sim,r=g.renderer,cam=g.flightCam.camera,gl=r.getContext();
        r.setAnimationLoop(null);
        const model=g.aircraft.model, p=model.position;
        cam.position.copy(p);cam.position.y+=6;cam.position.z+=24;cam.lookAt(p);cam.rotateZ(0.15);
        g.sky.update(cam.position);g.water.update(0,cam.position);
        const scene=new g.scene.constructor(); scene.background=g.sky.fogColor.clone().setHex(0xffffff);
        const shape=model.clone();shape.visible=true;scene.add(shape);
        let Basic;shape.traverse(o=>{if(!Basic && o.material?.isMeshBasicMaterial)Basic=o.material.constructor;});
        const black=new Basic({color:0,side:2,toneMapped:false});
        shape.traverse(o=>{if(o.isMesh)o.material=black;});
        g.deck.watch(scene);
        function sample(ratio) {
          r.setPixelRatio(ratio);g.deck.update(cam,26000,96000);g.deck.prepare(r,cam);r.render(scene,cam);
          const a=new Uint8Array(gl.drawingBufferWidth*gl.drawingBufferHeight*4);
          gl.readPixels(0,0,gl.drawingBufferWidth,gl.drawingBufferHeight,gl.RGBA,gl.UNSIGNED_BYTE,a);return a;
        }
        const ref=sample(3), w=gl.drawingBufferWidth/3,h=gl.drawingBufferHeight/3;
        const errors=[];
        for(const ratio of [1,2]) {
          const a=sample(ratio);let n=0,sum=0;
          for(let y=0;y<h;y++)for(let x=0;x<w;x++) {
            let ideal=0,test=0;
            for(let j=0;j<3;j++)for(let i=0;i<3;i++)ideal+=ref[4*((y*3+j)*3*w+3*x+i)]/9;
            if(ideal<1 || ideal>254)continue;
            for(let j=0;j<ratio;j++)for(let i=0;i<ratio;i++)test+=a[4*((y*ratio+j)*ratio*w+ratio*x+i)]/(ratio*ratio);
            n++;sum+=Math.abs(ideal-test);
          }
          errors.push({ratio,edges:n,meanError:Math.round(sum/n)});
        }
        black.dispose();r.render(g.scene,cam);
        return {samples:gl.getParameter(gl.SAMPLES),errors};
      })()`);
      console.log('Vector silhouette',wx,JSON.stringify(stats));
      assert.ok(stats.errors.every(e=>e.edges>100 && Number.isFinite(e.meanError)));
      await capture('vector-wing-'+wx);
      const hud=await evaluate(`(() => {
        const g=window.__sim,r=g.renderer, label=document.querySelector('#render-scale');
        g.applyQuality(g.save.quality);
        const scales=[],labels=[];
        const hold=(fps,slow,seconds)=>{
          for(let i=0;i<seconds;i++){g.fps=fps;g.fpsFrames=fps;g.slowFrames=slow;g.adaptResolution(1);}
          scales.push(r.getPixelRatio());
          labels.push(label.hidden ? '' : label.innerText.trim().replace(/\\s+/g,' '));
        };
        hold(24,1,4);hold(26,23,3);
        const box=label.getBoundingClientRect();
        const controls=[...document.querySelectorAll('#pausebtn,#navwrap,#appanel,#touch button,#touch .tbtn,#touch .stick-zone,#touch .throttle-zone')];
        const blocked=controls.filter(el=>{
          const b=el.getBoundingClientRect();
          return b.width && b.height && box.left<b.right && box.right>b.left && box.top<b.bottom && box.bottom>b.top;
        }).map(el=>el.id || el.innerText);
        g.screens.show('pause');const paused=label.hidden;g.screens.show(null);
        const resumed=!label.hidden;
        hold(60,0,14);hold(26,23,3);hold(60,0,14);
        return {scales,labels,paused,resumed,blocked,width:box.width};
      })()`);
      const {scales,labels}=hud;
      assert.ok(scales[1]<scales[0] && scales[2]===scales[0] && scales[3]===scales[1] && scales[4]===scales[3]);
      const expected='AUTO RES '+Math.round(100*scales[1]/scales[0])+'%';
      assert.deepEqual(labels,['',expected,'',expected,expected]);
      assert.ok(hud.paused && hud.resumed && hud.width>0);
      assert.deepEqual(hud.blocked,[]);
      assert.deepEqual(errors,[]);continue;
    }
    if (survey) {
      await evaluate(`(() => {
        const g=window.__sim; g.renderer.setAnimationLoop(null); g.renderer.setPixelRatio(1);
        g.terrain.forceFarBuild(-700,2800);
        document.head.insertAdjacentHTML('beforeend','<style>body * {visibility:hidden} canvas.gl {visibility:visible}</style>');
        g.deck.setTime(0,0,0); g.sky.setAir(0);
        if(g.rain) g.rain.lines.visible=false;
      })()`);
      for (const [name,pitch] of [['cruise',-0.16],['overhead',-1.45]]) {
        const spread=await evaluate(`(() => {
          const g=window.__sim, cam=g.flightCam.camera, r=g.renderer, gl=r.getContext();
          cam.position.set(-700,6096,2800);cam.lookAt(-180,6096+${pitch}*3000,-200);
          g.sky.update(cam.position);g.water.update(0,cam.position);
          g.deck.update(cam,26000,96000);g.deck.prepare(r,cam);r.render(g.scene,cam);
          // Middle third of the cloud-covered lower half of the cockpit view.
          // Robust contrast across a typical patch excludes sun, sky and isolated extrema.
          const w=Math.floor(gl.drawingBufferWidth/3),h=Math.floor(gl.drawingBufferHeight/6);
          const a=new Uint8Array(w*h*4);gl.readPixels(w,h,w,h,gl.RGBA,gl.UNSIGNED_BYTE,a);
          const values=[];for(let i=1;i<a.length;i+=4) values.push(a[i]);
          values.sort((a,b)=>a-b);
          return values[Math.floor(values.length*.9)]-values[Math.floor(values.length*.1)];
        })()`);
        console.log('20,000 ft',wx,name,'central 10–90% contrast',spread);
        await capture('survey-'+wx+'-'+name);
        if (wx==='rain' && name==='overhead') assert.ok(spread>=28,'rain hollows disappear from the overhead view');
      }
      if (wx==='fair') {
        const horizon=await evaluate(`(() => {
          const g=window.__sim,r=g.renderer,gl=r.getContext(),cam=g.flightCam.camera;
          cam.position.set(-700,12192,2800);
          const lit=g.deck.uniforms.wxLit.value, original=lit.clone(), results=[];
          for(const range of [105000,175000,250000]) {
            const dy=-(12192-1220)/range-range/(2*6371000);
            cam.lookAt(-700,12192+dy*1000,1800);
            g.sky.update(cam.position);g.water.update(0,cam.position);
            const row=()=>{
              g.deck.update(cam,44000,142000);g.deck.prepare(r,cam);r.render(g.scene,cam);
              const w=gl.drawingBufferWidth>>1,b=new Uint8Array(w*4);
              gl.readPixels(w>>1,gl.drawingBufferHeight>>1,w,1,gl.RGBA,gl.UNSIGNED_BYTE,b);return b;
            };
            lit.setScalar(1);const bright=row();lit.setScalar(0);const dark=row();
            let signal=0;for(let i=1;i<bright.length;i+=4)signal+=Math.abs(bright[i]-dark[i]);
            results.push(Math.round(signal/(bright.length/4)));
          }
          lit.copy(original);g.deck.prepare(r,cam);r.render(g.scene,cam);return results;
        })()`);
        console.log('40,000 ft Fair cloud signal at 105/175/250 km',horizon);
        await capture('survey-fair-horizon');
        assert.ok(horizon.every(value=>value>=2),'Fair weather ended before the distant horizon');
      }
      assert.deepEqual(errors,[]);
      continue;
    }
    if (motion) {
      const flightPerf = await evaluate(`(async () => {
        const r=window.__sim.renderer, tick=()=>new Promise(resolve=>requestAnimationFrame(resolve));
        for(let i=0;i<60;i++) await tick();
        const start=await tick();
        let last=start;
        const intervals=[];
        for(let i=0;i<120;i++) {const t=await tick(); intervals.push(t-last); last=t;}
        intervals.sort((a,b)=>a-b);
        r.setAnimationLoop(null);
        return {fps:Math.round(120000/(last-start)), p95:Math.round(intervals[113]), width:r.domElement.width};
      })()`);
      const series = await evaluate(`(async () => {
        const T = await import('/node_modules/.vite/deps/three.js');
        const g = window.__sim, r = g.renderer, gl = r.getContext(), cam = g.flightCam.camera;
        r.setPixelRatio(g.save.quality==='low' ? 1 : 2);
        const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
        const scene = new T.Scene(), sky = g.sky.dome.clone();
        const sea = new T.Mesh(new T.PlaneGeometry(300000,300000),
          new T.MeshBasicMaterial({color:0x264354,toneMapped:false}));
        sea.rotation.x = -Math.PI/2; scene.add(sky,sea); g.deck.watch(scene);
        const wx = g.wx.id;
        const poses = wx==='fog' ? [[460,-0.075],[170,-0.03]] :
          wx==='rain' ? [[3600,-0.17],[430,0.035]] :
          wx==='fair' ? [[1450,-0.045],[2450,-0.16]] : [[2400,-0.14]];
        poses.push([6096,-0.32]);
        if(wx==='fair') poses.push([12192,-0.08]);
        const results = [];
        for (const [y,pitch] of poses) {
          cam.position.set(-700,y,2800);
          cam.lookAt(-180,y+pitch*3000,-200);
          const poseQ = cam.quaternion.clone();
          g.sky.setAir(y<700 && wx!=='fog' ? 1 : 0); g.sky.update(cam.position); sky.position.copy(cam.position);
          g.deck.setTime(0,0,0);
          const render = () => {g.deck.update(cam,y>5000?26000:7000,y>5000?96000:32000); g.deck.prepare(r,cam); r.render(scene,cam);};
          const read = () => {
            render(); const a=new Uint8Array(4*w*h); gl.readPixels(0,0,w,h,gl.RGBA,gl.UNSIGNED_BYTE,a); return a;
          };
          cam.clearViewOffset();
          const reference=read(), histogram=new Uint32Array(256);
          // Bank around the optical axis, then register the image back to
          // the initial film plane. This also crosses cube-face boundaries.
          const angle=0.28, cs=Math.cos(angle), sn=Math.sin(angle);
          cam.quaternion.copy(poseQ); cam.rotateZ(angle);
          const roll=read(), rollErrors=new Uint32Array(256);
          let nr=0;
          for(let j=4;j<h-4;j+=3) for(let i=4;i<w-4;i+=3) {
            const x=i+0.5-w/2, y=j+0.5-h/2;
            const u=cs*x-sn*y+w/2-0.5, v=sn*x+cs*y+h/2-0.5;
            if(u<2 || u>w-3 || v<2 || v>h-3) continue;
            const ix=Math.floor(u), iy=Math.floor(v), tx=u-ix, ty=v-iy, k=4*(iy*w+ix)+1;
            const a=reference[k]*(1-tx)+reference[k+4]*tx;
            const b=reference[k+w*4]*(1-tx)+reference[k+w*4+4]*tx;
            rollErrors[Math.round(Math.abs(roll[4*(j*w+i)+1]-(a*(1-ty)+b*ty)))]++;
            nr++;
          }
          let rollP99=0, cum=rollErrors[0]; while(cum<nr*.99) cum+=rollErrors[++rollP99];
          cam.quaternion.copy(poseQ);
          let sum=0,n=0;
          // Exact pixel registration: shift the projection across the weather sampling
          // grid. Compare the SAME world rays, including the horizon and sea edges.
          for (const [dx,dy] of [[1,1],[3,2],[5,-3],[-4,1]]) {
            cam.setViewOffset(w,h,dx,dy,w,h); const img=read();
            for(let j=8;j<h-8;j+=2) for(let i=8;i<w-8;i+=2) {
              const a=(j*w+i)*4,b=((j-dy)*w+i+dx)*4;
              const err=Math.abs(reference[b+1]-img[a+1]);
              histogram[err]++; sum+=err;n++;
            }
          }
          cam.clearViewOffset();
          // Fly along a short transect at fixed attitude. A smooth density field
          // changes almost linearly over these one-metre steps. Count isolated jumps.
          let prev=reference, older=null, spike=0, count=0;
          for(let frame=1;frame<=8;frame++) {
            cam.position.x=-700+frame; cam.position.y=y+frame*0.12; sky.position.copy(cam.position);
            const img=read();
            if(older) for(let i=1;i<img.length;i+=16) {
              if(Math.abs(img[i]-2*prev[i]+older[i])>=8) spike++;count++;
            }
            older=prev;prev=img;
          }
          const times=[],px=new Uint8Array(4);
          for(let i=0;i<16;i++) {
            cam.quaternion.copy(poseQ);cam.rotateZ(i*0.008);
            const start=performance.now();render();gl.readPixels(0,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,px);
            if(i>=4) times.push(performance.now()-start);
          }
          times.sort((a,b)=>a-b);
          let p99=0,total=histogram[0]; while(total<n*.99) total+=histogram[++p99];
          results.push({y,w,h,phaseMean:+(sum/n).toFixed(3),phaseP99:p99,
            phaseOutliers:histogram.slice(5).reduce((a,b)=>a+b),spikesPerMillion:Math.round(1e6*spike/count),
            rollP99,medianMs:+times[6].toFixed(1)});
        }
        const [alt,slope] = poses[0];
        cam.position.set(-700,alt,2800);cam.lookAt(-180,alt+slope*3000,-200);
        g.sky.setAir(alt<700 && wx!=='fog' ? 1 : 0);
        g.sky.update(cam.position);g.water.update(0,cam.position);
        if(g.rain) g.rain.lines.visible=false;
        g.deck.update(cam,7000,32000);g.deck.prepare(r,cam);r.render(g.scene,cam);
        document.head.insertAdjacentHTML('beforeend','<style>body * {visibility:hidden} canvas.gl {visibility:visible}</style>');
        sea.geometry.dispose();sea.material.dispose();return results;
      })()`);
      console.log('Motion',wx,q,JSON.stringify(series),'full flight',flightPerf);
      await capture('motion-'+wx+'-'+q);
      for (const sample of series) {
        assert.ok(sample.phaseMean<0.12 && sample.phaseP99<=2 && sample.phaseOutliers<1500, 'view shift: '+JSON.stringify(sample));
        const spikeLimit=wx==='fair' ? 45 : 250;
        assert.ok(sample.spikesPerMillion<spikeLimit && sample.rollP99<=3, 'flight or bank: '+JSON.stringify(sample));
      }
      assert.deepEqual(errors,[]);
      continue;
    }
    if (desktop) {
      // Let streaming and shader compilation settle with the normal simulation
      // loop running. Sample actual presentation intervals, including missed frames.
      const result = await evaluate(`(async () => {
        const g = window.__sim, gl = g.renderer.getContext(), info = gl.getExtension('WEBGL_debug_renderer_info');
        const tick = () => new Promise(resolve => requestAnimationFrame(resolve));
        for (let i=0; i<65; i++) await tick();
        let prev = await tick();
        const times = [];
        for (let i=0; i<100; i++) {
          const now = await tick(); times.push(now - prev); prev = now;
        }
        times.sort((a,b) => a-b);
        return {gpu:info && gl.getParameter(info.UNMASKED_RENDERER_WEBGL), width:gl.drawingBufferWidth,
          height:gl.drawingBufferHeight, fps:100000/times.reduce((a,b)=>a+b), median:times[50], p95:times[94]};
      })()`);
      console.log(wx, JSON.stringify(result));
      const redraw = await evaluate(`(() => {
        const g = window.__sim, cam = g.flightCam.camera, r = g.renderer, gl = r.getContext();
        r.setAnimationLoop(null);
        // Compare completed redraws at the same resolution even when different
        // flights chose different adaptive scales during presentation timing.
        r.setPixelRatio(1);
        const pt = g.aircraft.state.pos, sample = new Uint8Array(4), result = {};
        for (const [name, height, pitch] of [['above',3600,-0.48],['below',160,0.07]]) {
          cam.position.set(pt.x,height,pt.z);
          cam.lookAt(pt.x+150,height+pitch*3000,pt.z-3000);
          g.sky.update(cam.position); g.water.update(0,cam.position);
          const times = [];
          for (let i=0; i<18; i++) {
            const start = performance.now();
            g.deck.update(cam,4600,15500);
            g.deck.prepare(r,cam);
            r.render(g.scene,cam);
            gl.readPixels(0,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,sample);
            if (i>=4) times.push(performance.now()-start);
          }
          times.sort((a,b)=>a-b);
          result[name] = Math.round(times[7]*10)/10;
        }
        return result;
      })()`);
      console.log(wx, 'median completed redraw ms', JSON.stringify(redraw));
      if (wx === 'clear') clearReference = redraw.above;
      else if (clearReference !== undefined)
        assert.ok(redraw.above < 2*clearReference+4, wx + ' cloud view exceeded twice the clear redraw time plus 4 ms');
      assert.deepEqual(errors, []);
      continue;
    }
    await evaluate('window.__sim.renderer.setAnimationLoop(null)');
    await capture(wx + '-' + q);
    if (wx === 'rain') {
      const deckPixels = await evaluate(`(async () => {
        const T = await import('/node_modules/.vite/deps/three.js');
        const g = window.__sim, r = g.renderer, cam = g.flightCam.camera, gl = r.getContext();
        document.head.insertAdjacentHTML('beforeend','<style>body * {visibility:hidden} canvas.gl {visibility:visible}</style>');
        const {x,z} = g.aircraft.state.pos;
        cam.position.set(x,3600,z);
        cam.lookAt(x+300,0,z-4500);
        g.sky.update(cam.position); g.sky.setAir(0); g.water.update(0,cam.position);
        g.rain.lines.visible=false;
        g.deck.update(cam,6000,22000);
        g.deck.prepare(r,cam);
        const scene = new T.Scene(), mat = new T.MeshBasicMaterial({toneMapped:false});
        const ground = new T.Mesh(new T.PlaneGeometry(200000,200000),mat);
        ground.rotation.x = -Math.PI/2;
        ground.position.set(x,0,z);
        scene.add(ground); g.deck.watch(scene);
        const pixels = colour => {
          mat.color.setHex(colour); r.render(scene,cam);
          const data = new Uint8Array(gl.drawingBufferWidth*gl.drawingBufferHeight*4);
          gl.readPixels(0,0,gl.drawingBufferWidth,gl.drawingBufferHeight,gl.RGBA,gl.UNSIGNED_BYTE,data);
          return data;
        };
        const white=pixels(0xffffff), black=pixels(0);
        let maxLeak=0, minBrightness=255, maxBrightness=0;
        for (let i=0;i<white.length;i+=4) {
          maxLeak=Math.max(maxLeak,white[i]-black[i]);
          minBrightness=Math.min(minBrightness,black[i]); maxBrightness=Math.max(maxBrightness,black[i]);
        }
        r.render(g.scene,cam);
        mat.dispose(); ground.geometry.dispose();
        return {maxLeak,minBrightness,maxBrightness};
      })()`);
      assert.ok(deckPixels.maxLeak <= 3 && deckPixels.maxBrightness-deckPixels.minBrightness > 12, JSON.stringify(deckPixels));
      await capture('rain-above');
      const curtain = await evaluate(`(async () => {
        const T = await import('/node_modules/.vite/deps/three.js');
        const g = window.__sim, r = g.renderer, cam = g.flightCam.camera, gl = r.getContext();
        const {x,z} = g.aircraft.state.pos;
        // Find a core close to the streamed world and a dry vantage over low ground.
        let cell, best = Infinity;
        for (let dz=-5500; dz<=5500; dz+=250) for (let dx=-5500; dx<=5500; dx+=250) {
          const cx=x+dx, cz=z+dz, ex=cx+1150, ez=cz+2650;
          if (Math.hypot(dx,dz)>=best || g.deck.rainAt(cx,130,cz)<0.98 ||
              g.deck.rainAt(ex,130,ez)>0.01 || g.gen.heightAt(ex,ez)>70) continue;
          best = Math.hypot(dx,dz); cell={cx,cz,ex,ez};
        }
        if (!cell) throw Error('No nearby shower edge');
        const {cx,cz,ex,ez}=cell;
        cam.position.set(ex,130,ez); g.sky.setAir(1); g.sky.update(cam.position); g.water.update(0,cam.position);
        const scene=new T.Scene(), mat=new T.MeshBasicMaterial({toneMapped:false});
        const target=new T.Mesh(new T.PlaneGeometry(11000,11000),mat);
        scene.add(target); g.deck.watch(scene);
        const range=Math.hypot(ex-cx,ez-cz)+600;
        const scores=[];
        // Identical targets at equal range, looking into a cell and along dry spokes.
        for (let i=0; i<16; i++) {
          const angle=Math.atan2(cx-ex,cz-ez)+i*Math.PI/8;
          target.position.set(ex+Math.sin(angle)*range,130,ez+Math.cos(angle)*range);
          cam.lookAt(target.position); target.quaternion.copy(cam.quaternion);
          g.deck.update(cam,5500,16000); g.deck.prepare(r,cam);
          const px=new Uint8Array(4);
          const read=c=>{mat.color.setHex(c);r.render(scene,cam);
            gl.readPixels(gl.drawingBufferWidth>>1,gl.drawingBufferHeight>>1,1,1,gl.RGBA,gl.UNSIGNED_BYTE,px);return px[0];};
          scores.push(read(0xffffff)-read(0));
        }
        // Frame the boundary between wet and dry air at the same range.
        let edge=0;
        for (let i=1;i<scores.length;i++)
          if (Math.abs(scores[i]-scores[(i+1)%16]) > Math.abs(scores[edge]-scores[(edge+1)%16])) edge=i;
        const heading=Math.atan2(cx-ex,cz-ez)+(edge+0.5)*Math.PI/8;
        cam.lookAt(ex+range*Math.sin(heading),230,ez+range*Math.cos(heading));
        g.deck.prepare(r,cam); r.render(g.scene,cam);
        mat.dispose(); target.geometry.dispose();
        return {wet:scores[0],dry:Math.max(...scores),atEye:g.deck.rainAt(ex,130,ez)};
      })()`);
      assert.ok(curtain.atEye<0.01 && curtain.wet<160 && curtain.dry>230, JSON.stringify(curtain));
      await capture('rain-curtain');
      console.log('Rain deck and shower contrast', deckPixels, curtain);
    }
    if (wx === 'clear') {
      const roof = await evaluate(`(() => {
        const {position:p,color:c} = window.__sim.terrain.houseGeo.attributes;
        let high=-Infinity,low=Infinity,ridgeWidth=0,eaveWidth=0;
        for (let i=0;i<p.count;i++) if (c.getX(i)<0.8) {
          high=Math.max(high,p.getY(i)); low=Math.min(low,p.getY(i));
        }
        for (let i=0;i<p.count;i++) if (c.getX(i)<0.8) {
          if (p.getY(i)>high-0.001) ridgeWidth=Math.max(ridgeWidth,Math.abs(p.getZ(i)));
          if (p.getY(i)<low+0.001) eaveWidth=Math.max(eaveWidth,Math.abs(p.getZ(i)));
        }
        return {high,low,ridgeWidth,eaveWidth};
      })()`);
      assert.ok(roof.high>1.4 && Math.abs(roof.low-1)<0.001 && roof.ridgeWidth<0.001 && roof.eaveWidth>0.5, JSON.stringify(roof));
    }
    if (nativeGpu) {
      const perf = await evaluate(`(() => {
        const g = window.__sim, gl = g.renderer.getContext();
        const info = gl.getExtension('WEBGL_debug_renderer_info');
        const times = [];
        for (let i = 0; i < 8; i++) {
          const t = performance.now();
          g.deck.prepare(g.renderer, g.flightCam.camera);
          g.renderer.render(g.scene, g.flightCam.camera);
          gl.readPixels(0,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array(4));
          if (i > 1) times.push(performance.now() - t);
        }
        times.sort((a,b) => a-b);
        return [info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : 'WebGL2',gl.drawingBufferWidth,gl.drawingBufferHeight,times[3]];
      })()`);
      console.log(wx, q, 'warm redraw (GPU readback included)', perf);
    }
    if (wx === 'fair') {
      // Face a real cumulus from its condensation level instead of seeing
      // only the bases from short final.
      const density = await evaluate(`(() => {
        const g = window.__sim, cam = g.flightCam.camera;
        let hit;
        for (let x=-3500; x<=3500 && !hit; x+=100)
          for (let z=-3500; z<=3500 && !hit; z+=100)
            if (g.deck.densityAt(x, 1210, z) > 0.99) hit = [x,1210,z];
        if (!hit) return 0;
        cam.position.set(hit[0]+50,hit[1]+160,hit[2]+1800);
        cam.lookAt(...hit);
        g.sky.update(cam.position); g.water.update(0,cam.position);
        g.deck.update(cam,3500,11500);
        g.deck.prepare(g.renderer,cam);
        g.aircraft.model.visible=false;
        g.renderer.render(g.scene,cam);
        return g.deck.densityAt(...hit);
      })()`);
      assert.ok(density > 0.99);
      await capture('cumulus-flank');
    }
    if (wx === 'fog') {
      const {values:samples, paths} = await evaluate(`(async () => {
        const g = window.__sim;
        const { Mesh, Scene, MeshBasicMaterial, PlaneGeometry, PerspectiveCamera } = await import('/node_modules/.vite/deps/three.js');
        const scene = new Scene(), camera = new PerspectiveCamera(55, 1, 0.1, 10000);
        camera.position.set(-700, 15, 2800);
        const target = new Mesh(new PlaneGeometry(1, 1), new MeshBasicMaterial({color:0, toneMapped:false}));
        scene.add(target);
        g.deck.watch(scene);
        g.deck.update(camera, 4600, 11500);
        g.deck.prepare(g.renderer,camera);
        const gl = g.renderer.getContext(), px = new Uint8Array(4), values = [];
        for (const distance of [5, 100, 125, 143, 150, 200, 350, 700, 1800]) {
          target.position.copy(camera.position);
          target.position.z -= distance;
          target.scale.setScalar(distance);
          g.renderer.render(scene, camera);
          gl.readPixels(gl.drawingBufferWidth >> 1, gl.drawingBufferHeight >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
          values.push(px[0]);
        }
        const lamp = new MeshBasicMaterial({color:0xffffff,toneMapped:false, userData:{weatherLamp:true}});
        const light = new Mesh(target.geometry,lamp);
        scene.add(light);
        light.visible = false;
        const contrast = (y, upward, luminous) => {
          const obj = luminous ? light : target;
          light.visible = luminous; target.visible = !luminous;
          camera.position.set(-700,y,2800);
          obj.position.copy(camera.position);
          obj.position.y += upward ? 699 : 0;
          obj.position.z -= upward ? 25 : 700;
          obj.scale.setScalar(700);
          camera.lookAt(obj.position);
          g.deck.prepare(g.renderer,camera);
          obj.quaternion.copy(camera.quaternion);
          const read = white => {
            obj.material.color.setHex(white ? 0xffffff : 0);
            g.renderer.render(scene,camera);
            gl.readPixels(gl.drawingBufferWidth >> 1,gl.drawingBufferHeight >> 1,1,1,gl.RGBA,gl.UNSIGNED_BYTE,px);
            return px[0];
          };
          return read(true) - read(false);
        };
        const paths = [contrast(30,false,false), contrast(30,false,true), contrast(110,true,false), contrast(330,false,false)];
        lamp.dispose(); target.material.dispose(); target.geometry.dispose();
        return {values, paths};

      })()`);
      assert.ok(samples[0] < samples[1] && samples[5] < samples[6] && samples[6] < samples[7], 'fog builds progressively: ' + samples);
      assert.ok(samples[4] - samples[2] < 14 && samples[7] > 45, 'smooth across former wall: ' + samples);
      assert.ok(paths[0] > 4 && paths[0] < 28 && paths[1] > paths[0] &&
        paths[2] > paths[1] * 2 && paths[3] >= 250, 'sightline contrasts: ' + paths);
      const reports = await evaluate(`[window.__sim.deck.report(-700,8,2800,0),window.__sim.deck.report(-700,350,2800,0)]`);
      assert.match(reports[0], /FOG · VIS 700 M/);
      assert.match(reports[1], /VIS 10\+ KM/);
      const replay = await evaluate(`(() => {
        const g = window.__sim;
        const snapshot = () => [g.flightSeed, g.ilsTuned.ident, ...g.aircraft.state.pos.toArray(), g.windFromDeg, g.windKt, ...g.deck.drift.toArray()];
        g.startFlight(true);
        const initial = snapshot();
        g.updateFlightWind(11);
        g.pause();
        g.screens.pauseEl.querySelector('.repeat-approach').click();
        return [initial, snapshot()];
      })()`);
      assert.deepEqual(replay[0], replay[1]);
      // Fly the ILS with the ordinary input, autopilot, wind, physics and
      // landing grading. Only drawing is decoupled from the fixed trial clock.
      const shortFinal = await evaluate(`(() => {
        const g = window.__sim;
        // Let normal world streaming catch up at the test aircraft position.
        for (let i = 0; i < 5000 && g.state === 'flying' && g.aircraft.state.pos.y > 45; i++) {
          g.simTime += 1/30;
          g.flyFrame(1/30);
        }
        g.frame();
        return {y:g.aircraft.state.pos.y, density:g.deck.densityAt(g.aircraft.state.pos.x,g.aircraft.state.pos.y,g.aircraft.state.pos.z)};
      })()`);
      assert.ok(shortFinal.y < 46 && shortFinal.density > 0.5, JSON.stringify(shortFinal));
      await capture('fog-short-final-' + q);
      const result = await evaluate(`(() => {
        const g = window.__sim;
        for (let i = 0; i < 6000 && g.state === 'flying'; i++) {
          g.simTime += 1/30;
          g.flyFrame(1/30);
        }
        return {state:g.state, grade:g.lastLanding?.score.score, crash:g.aircraft.state.crashReason};
      })()`);
      assert.equal(result.state, 'victory', JSON.stringify(result));
      assert.ok(result.grade > 65, JSON.stringify(result));
      console.log('Dawn approach', q, result, 'contrasts (runway/lamp/up/clear)', paths);
      console.log(wx, q, 'pixel samples', samples.join(', '), 'and replay matched');
      const restart = await evaluate(`(() => {
        const g = window.__sim;
        g.autoFly = false;
        const url = new URL(location.href);
        url.searchParams.delete('wind');
        history.replaceState(null, '', url);
        const a = () => [g.flightSeed,g.ilsTuned.ident,g.windKt,g.windFromDeg,...g.aircraft.state.pos.toArray(),...g.deck.drift.toArray()];
        g.startFlight(false);
        const first = a();
        g.startFlight(true);
        const retry = a();
        g.startFlight(false);
        return [first,retry,a()];
      })()`);
      assert.deepEqual(restart[0], restart[1]);
      assert.notDeepEqual(restart[1], restart[2]);
      assert.ok(restart[0][2] <= 5 && restart[2][2] <= 5, 'Fog wind range');
    } else console.log(wx, q, 'rendered');
    if (errors.length) throw Error(errors.join('\n'));
  }
} finally {
  active = false;
  ws?.close();
  proc.kill();
  if (proc.exitCode === null && proc.signalCode === null) await new Promise(resolve => proc.once('exit', resolve));
  // mkdtemp created this unique directory specifically for this test.
  if (path.dirname(profile) === path.resolve(tmpdir()) && path.basename(profile).startsWith('slipstream-weather-'))
    await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
