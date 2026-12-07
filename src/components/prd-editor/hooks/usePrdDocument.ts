import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../../../utils/api';
import { PRD_TEMPLATE } from '../constants';
import type { PrdFile } from '../types';
import { createDefaultPrdName, sanitizeFileName, stripPrdExtension } from '../utils/fileName';

type UsePrdDocumentArgs = {
  file?: PrdFile | null;
  isNewFile: boolean;
  initialContent: string;
};

type PrdDocument =
  | { target: object; kind: 'ready'; content: string; name: string }
  | { target: object; kind: 'failed'; message: string };

export function usePrdDocument({ file, isNewFile, initialContent }: UsePrdDocumentArgs) {
  const [result, setResult] = useState<PrdDocument | null>(null);
  const name = file?.name;
  const projectId = file?.projectId;
  const path = file?.path;
  const suppliedContent = file?.content;
  const target = useMemo(() => ({ name, projectId, path, suppliedContent, isNewFile, initialContent }),
    [name, projectId, path, suppliedContent, isNewFile, initialContent]);
  const current = result?.target === target ? result : null;

  useEffect(() => {
    const controller = new AbortController();
    const initialize = async () => {
      const name = target.name ? stripPrdExtension(target.name) : createDefaultPrdName(new Date());
      try {
        if (target.isNewFile) {
          setResult({ target, kind: 'ready', name, content: target.initialContent || PRD_TEMPLATE });
          return;
        }
        if (typeof target.suppliedContent === 'string') {
          setResult({ target, kind: 'ready', name, content: target.suppliedContent });
          return;
        }
        if (!target.projectId || !target.path) throw new Error('Missing file location');
        const response = await api.readFile(target.projectId, target.path, { signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (typeof data.content !== 'string') throw new Error('Invalid file content');
        if (!controller.signal.aborted) setResult({ target, kind: 'ready', name, content: data.content });
      } catch (error) {
        if (!controller.signal.aborted) {
          setResult({ target, kind: 'failed', message: error instanceof Error ? error.message : String(error) });
        }
      }
    };
    void initialize();
    return () => controller.abort();
  }, [target]);

  const setContent = useCallback((content: string) => {
    setResult((previous) => previous?.target === target && previous.kind === 'ready'
      ? { ...previous, content }
      : previous);
  }, [target]);

  const setFileName = useCallback((nextFileName: string) => {
    setResult((previous) => previous?.target === target && previous.kind === 'ready'
      ? { ...previous, name: sanitizeFileName(nextFileName) }
      : previous);
  }, [target]);

  return {
    content: current?.kind === 'ready' ? current.content : '',
    fileName: current?.kind === 'ready' ? current.name : '',
    setContent,
    setFileName,
    loading: !current,
    loadError: current?.kind === 'failed' ? current.message : null,
    canSave: current?.kind === 'ready',
  };
}
