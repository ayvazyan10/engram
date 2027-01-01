import { useEffect, useRef } from 'react';
import { useRouteStore } from '../../shell/routeStore.js';
import { NOT_INDEXED, useCodeProject, useCodeStore } from './codeStore.js';
import { CodeState } from './parts.js';
import Overview from './Overview.js';
import AreaView from './AreaView.js';
import FileView from './FileView.js';
import './code.css';
import './code-panels.css';
import './code-file.css';
import './code-phone.css';

/** The command that builds a code map, shown wherever there is none. */
export const INDEX_COMMAND = 'engram map index';

/**
 * Code: what the code map knows about a project's code, beside the memories
 * that explain it. `#/code` is the overview, `?area=` one area, `?file=` (and
 * `&sym=`) one file. The project follows the Atlas scope.
 */
export default function CodeView() {
  const params = useRouteStore((s) => s.route.params);
  const navigate = useRouteStore((s) => s.navigate);
  const projects = useCodeStore((s) => s.projects);
  const projectsError = useCodeStore((s) => s.projectsError);
  const loadProjects = useCodeStore((s) => s.loadProjects);
  const loadOverview = useCodeStore((s) => s.loadOverview);
  const project = useCodeProject();
  const ns = project?.ns ?? null;
  const overview = useCodeStore((s) => (s.ns === ns ? s.overview : null));
  const overviewError = useCodeStore((s) => (s.ns === ns ? s.overviewError : null));

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);
  useEffect(() => {
    if (ns) void loadOverview(ns);
  }, [ns, loadOverview]);

  // Another project was picked on a file or an area: it need not have that path.
  const shown = useRef(ns);
  useEffect(() => {
    if (shown.current && ns !== shown.current && (params.file || params.area)) navigate('/code');
    shown.current = ns;
  }, [ns, params, navigate]);

  if (projectsError) {
    return (
      <CodeState
        title="Could not load the code map"
        body={projectsError}
        action={<button type="button" className="at-btn sec" onClick={() => void loadProjects(true)}>Try again</button>}
      />
    );
  }
  if (!projects) return <CodeState loading title="Loading the code map…" />;
  if (!project) {
    return (
      <CodeState
        title="No code map yet"
        body={
          <>
            Run <code>{INDEX_COMMAND}</code> in a repository. Its areas, files and symbols appear here, next to the memories that explain them.
          </>
        }
      />
    );
  }
  if (params.file) return <FileView ns={project.ns} path={params.file} sym={params.sym ?? null} />;
  if (params.area) return <AreaView ns={project.ns} id={params.area} />;
  if (overviewError === NOT_INDEXED) {
    return (
      <CodeState
        title={`${project.name} has no code map yet`}
        body={
          <>
            Run <code>{INDEX_COMMAND}</code> in {project.ns} to map its code.
          </>
        }
      />
    );
  }
  if (overviewError) {
    return (
      <CodeState
        title="Could not load the overview"
        body={overviewError}
        action={<button type="button" className="at-btn sec" onClick={() => void loadOverview(project.ns, true)}>Try again</button>}
      />
    );
  }
  if (!overview) return <CodeState loading title="Loading the overview…" />;
  if (overview.areas.length === 0) {
    return <CodeState title="No areas found" body={`The code map of ${project.name} has no files yet. Run ${INDEX_COMMAND} there again.`} />;
  }
  return <Overview ns={project.ns} overview={overview} />;
}
