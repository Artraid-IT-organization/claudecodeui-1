import { useCallback, useEffect, useRef } from 'react';
import { EditorView } from '@codemirror/view';
import type { FileLocation } from '../../../../utils/fileReference';
import CodeMirror from '@uiw/react-codemirror';
import { oneDark } from '@codemirror/theme-one-dark';
import type { Extension } from '@codemirror/state';
import MarkdownPreview from './markdown/MarkdownPreview';

type CodeEditorSurfaceProps = {
  content: string;
  onChange: (value: string) => void;
  markdownPreview: boolean;
  isMarkdownFile: boolean;
  isDarkMode: boolean;
  fontSize: number;
  showLineNumbers: boolean;
  extensions: Extension[];
  location?: FileLocation;
};

export default function CodeEditorSurface({
  content,
  onChange,
  markdownPreview,
  isMarkdownFile,
  isDarkMode,
  fontSize,
  showLineNumbers,
  extensions,
  location,
}: CodeEditorSurfaceProps) {
  const editorRef = useRef<EditorView | null>(null);
  const positionEditor = useCallback((view: EditorView) => {
    if (!location) return;
    const findHeading = (fragment: string): number | undefined => {
      const headings = new Map<string, number>();
      for (let line = 1; line <= view.state.doc.lines; line += 1) {
        const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(view.state.doc.line(line).text);
        if (!heading) continue;
        const slug = heading[1].toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, '').replace(/ /g, '-');
        const previous = headings.get(slug) ?? 0;
        headings.set(slug, previous + 1);
        if (fragment === (previous ? `${slug}-${previous}` : slug)) return line;
      }
      return undefined;
    };
    const lineNumber = location.line ?? (location.fragment ? findHeading(location.fragment) : undefined);
    if (!lineNumber) return;
    const line = view.state.doc.line(Math.min(lineNumber, view.state.doc.lines));
    const anchor = line.from + Math.min((location.column ?? 1) - 1, line.length);
    view.dispatch({
      selection: { anchor },
      effects: EditorView.scrollIntoView(anchor, { y: 'center' }),
    });
  }, [location]);
  useEffect(() => {
    if (editorRef.current && !markdownPreview) positionEditor(editorRef.current);
  }, [positionEditor, markdownPreview]);

  const onCreateEditor = useCallback((view: EditorView) => {
    editorRef.current = view;
    positionEditor(view);
  }, [positionEditor]);

  if (markdownPreview && isMarkdownFile) {
    return (
      <div className="h-full overflow-y-auto bg-white dark:bg-gray-900">
        <div className="prose prose-sm mx-auto max-w-4xl max-w-none px-8 py-6 dark:prose-invert prose-headings:font-semibold prose-a:text-blue-600 prose-code:text-sm prose-pre:bg-gray-900 prose-img:rounded-lg dark:prose-a:text-blue-400">
          <MarkdownPreview content={content} />
        </div>
      </div>
    );
  }

  return (
    <CodeMirror
      onCreateEditor={onCreateEditor}
      value={content}
      onChange={onChange}
      extensions={extensions}
      theme={isDarkMode ? oneDark : undefined}
      height="100%"
      style={{
        fontSize: `${fontSize}px`,
        height: '100%',
      }}
      basicSetup={{
        lineNumbers: showLineNumbers,
        foldGutter: true,
        dropCursor: false,
        allowMultipleSelections: false,
        indentOnInput: true,
        bracketMatching: true,
        closeBrackets: true,
        autocompletion: true,
        highlightSelectionMatches: true,
        searchKeymap: true,
      }}
    />
  );
}
