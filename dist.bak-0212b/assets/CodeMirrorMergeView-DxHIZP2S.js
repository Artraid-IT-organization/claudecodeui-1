import{j as l}from"./index-DXkj5MhW.js";import{r as t}from"./vendor-react-DqmZJazQ.js";import{E as g,a,l as u,s as E,d as p,o as w}from"./index-C3_i9lt_.js";import{g as h,M as x}from"./editorExtensions-CTmQLAbM.js";const f="cm-tool-diff-merge-view-styles",v=`
.cm-tool-diff-merge-view .cm-mergeViewEditor + .cm-mergeViewEditor {
  border-left: 1px solid rgba(0, 0, 0, 0.1);
}
.dark .cm-tool-diff-merge-view .cm-mergeViewEditor + .cm-mergeViewEditor {
  border-left-color: rgba(255, 255, 255, 0.1);
}
.cm-tool-diff-merge-view .cm-editor {
  font-size: 11px;
}
.cm-tool-diff-merge-view .cm-content,
.cm-tool-diff-merge-view .cm-gutters {
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
}
.cm-tool-diff-merge-view .cm-scroller {
  line-height: 1.5;
}
.cm-tool-diff-merge-view .cm-gutters {
  background: transparent;
  border-right: none;
}
`;function y(){if(typeof document>"u"||document.getElementById(f))return;const e=document.createElement("style");e.id=f,e.textContent=v,document.head.appendChild(e)}const R=({oldContent:e,newContent:r,filePath:i,isDarkMode:n})=>{const s=t.useRef(null),m=t.useMemo(()=>h(i||""),[i]);return t.useEffect(()=>{y()},[]),t.useEffect(()=>{const c=s.current;if(!c)return;const o=[g.readOnly.of(!0),a.editable.of(!1),u(),a.lineWrapping,E(p,{fallback:!0}),...m];n&&o.push(w);const d=new x({parent:c,a:{doc:e,extensions:o},b:{doc:r,extensions:o},highlightChanges:!0,gutter:!0});return()=>{d.destroy()}},[e,r,m,n]),l.jsx("div",{ref:s,className:"cm-tool-diff-merge-view"})};export{R as CodeMirrorMergeView,R as default};
