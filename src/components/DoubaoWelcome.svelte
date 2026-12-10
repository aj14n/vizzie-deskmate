<script lang="ts">
  import Icon from './Icon.svelte';
  import logoUrl from '../assets/vizzie-deskmate-icon.svg';

  let { onReview, onExplore }: { onReview: () => void; onExplore: () => void } = $props();
</script>

<section class="welcome" aria-labelledby="welcome-title">
  <div class="art" aria-hidden="true">
    <div class="guides"></div>
    <span class="registration top-left"></span>
    <span class="registration bottom-right"></span>
    <div class="art-object">
      <div class="art-echo"></div>
      <div class="art-selection">
        <img src={logoUrl} alt="" width="88" height="88" />
        <i></i><i></i><i></i><i></i>
      </div>
      <span class="art-cursor"></span>
    </div>
  </div>

  <div class="greeting">
    <h1 id="welcome-title">想做什么？</h1>
  </div>

  <div class="starters">
    <button type="button" onclick={onReview}>
      <span class="starter-icon"><Icon name="frame" size={13} /></span>
      <span>检查设计</span>
      <Icon name="arrow-right" size={13} />
    </button>
    <button type="button" onclick={onExplore}>
      <span class="starter-icon"><Icon name="spark" size={15} /></span>
      <span>探索视觉方向</span>
      <Icon name="arrow-right" size={13} />
    </button>
  </div>
</section>

<style>
  .welcome { display:grid; gap:16px; width:100%; max-width:460px; margin:auto; padding-block:10px; }
  .art {
    position:relative;
    display:grid;
    place-items:center;
    height:clamp(142px, 27dvh, 186px);
    isolation:isolate;
    overflow:hidden;
    border:1px solid var(--line);
    border-radius:8px;
    background-color:var(--art);
    background-image:radial-gradient(var(--art-dot) .75px, transparent .75px);
    background-size:12px 12px;
    background-position:center;
  }
  .guides { position:absolute; inset:0; pointer-events:none; }
  .guides::before, .guides::after { content:''; position:absolute; background:var(--art-guide); }
  .guides::before { width:1px; left:50%; inset-block:0; }
  .guides::after { height:1px; top:50%; inset-inline:0; }
  .registration { position:absolute; width:10px; height:10px; border-color:var(--art-register); }
  .top-left { inset:12px auto auto 12px; border-top:1px solid; border-left:1px solid; color:var(--art-register); }
  .bottom-right { inset:auto 12px 12px auto; border-bottom:1px solid; border-right:1px solid; color:var(--art-register); }
  .art-object { width:106px; height:106px; position:relative; }
  .art-echo {
    position:absolute;
    inset:0;
    transform:translate(-16px, 14px);
    border:1px solid var(--art-echo);
    background:var(--art-plane);
  }
  .art-selection {
    position:relative;
    width:100%;
    height:100%;
    display:grid;
    place-items:center;
    border:1px solid var(--accent);
    background:var(--art-plane);
  }
  .art-selection img { display:block; border-radius:14px; }
  .art-selection i {
    position:absolute;
    width:6px;
    height:6px;
    background:var(--art);
    border:1px solid var(--accent);
    inset:-3px auto auto -3px;
  }
  .art-selection i:nth-of-type(2) { inset:-3px -3px auto auto; }
  .art-selection i:nth-of-type(3) { inset:auto auto -3px -3px; }
  .art-selection i:nth-of-type(4) { inset:auto -3px -3px auto; }
  .art-cursor {
    position:absolute;
    right:-29px;
    bottom:-12px;
    width:19px;
    height:24px;
    clip-path:polygon(0 0, 100% 62%, 57% 63%, 75% 93%, 57% 100%, 37% 68%, 14% 94%);
    background:var(--accent);
  }
  .greeting h1 { margin:0; font-size:25px; font-weight:650; line-height:1.22; letter-spacing:-.055em; }
  .starters { display:grid; grid-template-columns:repeat(2, minmax(0,1fr)); gap:8px; }
  .starters button {
    display:grid;
    grid-template-columns:auto minmax(0,1fr) auto;
    gap:7px;
    align-items:center;
    text-align:left;
    padding:5px 8px 5px 5px;
    color:var(--ink);
    background:var(--surface);
    border:1px solid var(--line);
    border-radius:6px;
    font-size:12px;
    line-height:1.4;
  }
  .starters button:hover { background:var(--hover); border-color:var(--line-strong); }
  .starter-icon {
    display:grid;
    place-items:center;
    width:26px;
    height:26px;
    color:var(--accent);
    background:var(--accent-wash);
    border-radius:4px;
  }
  .starters button > :global(svg) { color:var(--muted); }
  @media (max-height:570px) {
    .welcome { gap:12px; }
    .art { height:136px; }
  }
  @media (max-height:490px) {
    .art { height:112px; }
    .art-object { transform:scale(.78); }
  }
  @media (max-width:285px) {
    .starters { grid-template-columns:minmax(0,1fr); }
  }
</style>
