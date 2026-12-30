// The standalone form uses the same paper, navy and button colors as the site.
export const pageStyle = `
:root { color-scheme:light dark; --paper:#f3e9d2; --card:#fdf8ec; --ink:#1e2a38; --body:#43536a; --line:#e2d5b4; --accent:#a05040 }
@media (prefers-color-scheme:dark) {
  :root { --paper:#101b27; --card:#1e2d3e; --ink:#fff8e6; --body:#d0dbe6; --line:#3e5269; --accent:#ffda71 }
}
* { box-sizing:border-box }
body { margin:0; background:radial-gradient(ellipse at top,#f7c94813,transparent 75%),var(--paper); color:var(--ink);
  font: 1.1rem/1.55 ui-rounded,"Nunito","Avenir Next",system-ui,sans-serif; text-align:center }
main { min-height:100svh; display:grid; align-content:center; justify-items:center; padding:2rem 1rem 9vh; gap:2rem }
.brand { display:inline-flex; align-items:center; gap:.56rem; color:inherit; font-size:1.6rem; line-height:1; font-weight:850; letter-spacing:-.05em; text-decoration:none }
.brand img,.letter { filter:drop-shadow(0 3px 0 #0002) }
article { width:min(100%,38rem); padding:clamp(1.35rem,5vw,3.25rem); padding-top:2rem; border:1px solid var(--line);
  border-radius:1.8rem; background:var(--card); box-shadow:0 4px var(--line),0 16px 32px #0001 }
.letter { width:7.5rem; margin-bottom:1rem }
section { color:var(--body); display:grid; gap:1.25rem; justify-items:center; overflow-wrap:anywhere }
h1 { font-size:clamp(1.62rem,4vw,2.15rem); line-height:1.15; letter-spacing:-.035em; font-weight:850; color:var(--ink); text-wrap:balance }
p,h1,form { margin:0 }
p { max-width:43ch; text-wrap:pretty }
.after { width:100%; border-top:1px solid var(--line); padding-top:1.35rem; margin-top:.3rem }
a,.inline button { color:var(--accent); font-weight:750; text-decoration:underline; text-underline-offset:.2em }
button { font:inherit; cursor:pointer }
.inline { display:inline }
.inline button { border:0; padding:0; background:none }
form:not(.inline) button { background:linear-gradient(#ffe282,#f7c948); color:#1e2a38; border:1px solid #c28e12;
  padding:.8rem 1.65rem; font-weight:800; border-radius:.85rem; box-shadow:0 3px #c28e12,0 6px 10px #0001 }
button:hover { filter:brightness(1.06) }
button:active { transform:translateY(2px) }
:focus-visible { outline:3px solid var(--ink); outline-offset:4px }
@media (max-width:32rem) { body {font-size:1rem} main {gap:1.5rem;padding-bottom:3rem} .letter {width:6.25rem} }
.question h1 { margin-bottom:1.5rem }
p span { white-space:nowrap }
`;
