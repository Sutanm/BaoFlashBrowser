import React, { useEffect, useRef } from 'react';
import CodeMirror from 'codemirror';
import 'codemirror/lib/codemirror.css';
import 'codemirror/mode/javascript/javascript.js';
import 'codemirror/addon/edit/matchbrackets.js';
import './userscript-editor.css';

interface UserscriptEditorProps {
  value: string;
  onChange: (value: string) => void;
}

// CodeMirror 5 based userscript editor (plain-textarea replacement). The
// component is controlled: external `value` changes are synced without
// disturbing the cursor, and edits flow out through onChange.
const UserscriptEditor: React.FC<UserscriptEditorProps> = ({ value, onChange }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<CodeMirror.Editor | null>(null);

  useEffect(() => {
    if (!containerRef.current || editorRef.current) return;
    const cm = CodeMirror(containerRef.current, {
      value,
      mode: 'javascript',
      lineNumbers: true,
      tabSize: 2,
      indentUnit: 2,
      matchBrackets: true,
      spellcheck: false,
      lineWrapping: false,
    });
    editorRef.current = cm;
    cm.on('change', () => onChange(cm.getValue()));

    // CodeMirror computes line heights and the viewport at init time. The
    // editor lives inside UserscriptsPage, which is always mounted but hidden
    // (display:none on an ancestor) until the about:userscripts tab is active.
    // On first mount the container is hidden, so CodeMirror measures a
    // 0-height viewport and every line renders 0px tall (no scrollbars).
    // Refresh once the container becomes visible: poll visibility and refresh
    // a few times (visible + settled) so the scrollbars and line heights are
    // correct by the time the user opens the editor.
    const refresh = () => {
      try { cm.refresh(); } catch { /* container may be gone */ }
    };
    const el = containerRef.current;
    const isVisible = () => {
      try { return !!el && el.offsetParent !== null; } catch { return false; }
    };
    let visibleRuns = 0;
    const pollTimer = window.setInterval(() => {
      if (!isVisible()) {
        visibleRuns = 0;
        return;
      }
      refresh();
      // Refresh a few times over ~1s once visible to settle height/scrollbars.
      visibleRuns += 1;
      if (visibleRuns >= 5) window.clearInterval(pollTimer);
    }, 250);
    const timers: number[] = [];
    for (let i = 0; i < 5; i++) timers.push(window.setTimeout(refresh, i * 200));

    return () => {
      window.clearInterval(pollTimer);
      timers.forEach((t) => window.clearTimeout(t));
      editorRef.current = null;
      cm.getWrapperElement().remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const cm = editorRef.current;
    if (cm && cm.getValue() !== value) {
      const cursor = cm.getCursor();
      cm.setValue(value);
      cm.setCursor(cursor);
    }
  }, [value]);

  return <div ref={containerRef} className="userscript-editor" />;
};

export default UserscriptEditor;
