import type { Project } from '../types/app';

// Проверяем до передачи данных в setProjects. React может вызвать updater
// на следующем рендере, когда try/catch сетевого запроса уже не действует.
export async function readProjectList(response: Response): Promise<Project[]> {
  if (!response.ok) throw new Error(`Projects HTTP ${response.status}`);
  const data: unknown = await response.json();
  if (!Array.isArray(data) || !data.every(project =>
    project && typeof project.projectId === 'string'
    && (project.sessions == null || (Array.isArray(project.sessions)
      && project.sessions.every((session: unknown) => session && typeof session === 'object'))),
  )) throw new Error('Invalid project list');
  return data;
}
