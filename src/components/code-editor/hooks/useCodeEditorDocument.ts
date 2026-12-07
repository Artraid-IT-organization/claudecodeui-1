import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../../utils/api';
import type { CodeEditorFile } from '../types/types';
import { isBinaryFile } from '../utils/binaryFile';
import { getPreviewKind } from '../utils/previewableFile';

type UseCodeEditorDocumentParams = {
  file: CodeEditorFile;
  projectPath?: string;
};

type DocumentLoad =
  | { target: object; kind: 'ready'; content: string; savePath: string; revision: string }
  | { target: object; kind: 'failed'; message: string };

type SaveResult = { target: object; savedAt?: number; error?: string };

const getErrorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

export const useCodeEditorDocument = ({ file, projectPath }: UseCodeEditorDocumentParams) => {
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loaded, setLoaded] = useState<DocumentLoad | null>(null);
  const [saveResult, setSaveResult] = useState<SaveResult | null>(null);
  const [savingTarget, setSavingTarget] = useState<object | null>(null);
  const inFlightSaves = useRef(new Set<string>());
  const previewKind = getPreviewKind(file.name);
  const isBinary = isBinaryFile(file.name);
  const fileProjectId = file.projectId ?? projectPath;
  const filePath = file.path;
  const resolveByName = Boolean(file.location);
  // Identity also changes on retries. Resolution from an older request cannot
  // enable writes or replace the buffer of the currently selected document.
  const target = useMemo(() => ({ fileProjectId, filePath, loadAttempt, resolveByName }), [fileProjectId, filePath, loadAttempt, resolveByName]);
  const current = loaded?.target === target ? loaded : null;
  const document = current?.kind === 'ready' ? current : null;
  const content = document?.content ?? '';
  const loadError = current?.kind === 'failed' ? current.message : null;
  const textFile = !previewKind && !isBinary;
  const retryLoad = useCallback(() => setLoadAttempt((attempt) => attempt + 1), []);

  useEffect(() => {
    if (!textFile) return;
    const controller = new AbortController();
    const load = async () => {
      try {
        if (!target.fileProjectId) throw new Error('Missing project identifier');
        // Diff tool payloads can be fragments. The editable buffer always comes
        // from a successful read of the actual file.
        const response = await api.readFile(target.fileProjectId, target.filePath, { signal: controller.signal, resolveByName: target.resolveByName });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (typeof data.content !== 'string' || typeof data.path !== 'string' || typeof data.revision !== 'string') {
          throw new Error('Invalid file content');
        }
        if (!controller.signal.aborted) setLoaded({
          target, kind: 'ready', content: data.content, savePath: data.path, revision: data.revision,
        });
      } catch (error) {
        if (!controller.signal.aborted) setLoaded({ target, kind: 'failed', message: getErrorMessage(error) });
      }
    };
    void load();
    return () => controller.abort();
  }, [target, textFile]);

  const setContent = useCallback((nextContent: string) => {
    setLoaded((previous) => previous?.target === target && previous.kind === 'ready'
      ? { ...previous, content: nextContent }
      : previous);
  }, [target]);

  const handleSave = useCallback(async () => {
    if (!textFile || !document || !target.fileProjectId) return;
    const saveKey = JSON.stringify([target.fileProjectId, document.savePath]);
    if (inFlightSaves.current.has(saveKey)) return;
    inFlightSaves.current.add(saveKey);
    setSavingTarget(target);
    setSaveResult(null);

    try {
      const response = await api.saveFile(target.fileProjectId, document.savePath, document.content, document.revision);
      if (!response.ok) {
        const errorData = response.headers.get('content-type')?.includes('application/json')
          ? await response.json()
          : null;
        throw new Error(errorData?.error || `Save failed: ${response.status} ${response.statusText}`);
      }
      const data = await response.json();
      setLoaded((previous) => previous?.target === target && previous.kind === 'ready'
        ? { ...previous, revision: data.revision }
        : previous);
      setSaveResult({ target, savedAt: Date.now() });
    } catch (error) {
      setSaveResult({ target, error: getErrorMessage(error) });
    } finally {
      inFlightSaves.current.delete(saveKey);
      setSavingTarget((previous) => previous === target ? null : previous);
    }
  }, [document, target, textFile]);

  useEffect(() => {
    if (!saveResult?.savedAt) return;
    const timeout = window.setTimeout(() => {
      setSaveResult((previous) => previous === saveResult ? null : previous);
    }, 2000);
    return () => window.clearTimeout(timeout);
  }, [saveResult]);

  const handleDownload = useCallback(() => {
    if (!document) return;
    const blob = new Blob([document.content], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const anchor = window.document.createElement('a');
    anchor.href = url;
    anchor.download = file.name;
    window.document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }, [document, file.name]);

  return {
    content,
    setContent,
    loading: textFile && !current,
    loadError,
    retryLoad,
    saving: savingTarget === target,
    saveSuccess: saveResult?.target === target && Boolean(saveResult.savedAt),
    saveError: saveResult?.target === target ? saveResult.error : null,
    isBinary,
    previewKind,
    fileProjectId,
    handleSave,
    handleDownload,
  };
};
