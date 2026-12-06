import {
  Code2,
  Database,
  File,
  FileArchive,
  FileCode,
  FileCode2,
  FileImage,
  FileJson2,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  FileType,
  Folder,
  FolderOpen,
  Laptop,
  Monitor,
  Server,
} from 'lucide-react';
import type { FilePlace } from './files.ts';
import { fileIconKind } from './fileViewer.ts';

export function iconOf(name: string, directory = false, open = false) {
  const kind = fileIconKind(name, directory);
  if (kind === 'folder')
    return open ? (
      <FolderOpen className="file-icon folder" />
    ) : (
      <Folder className="file-icon folder" />
    );
  switch (kind) {
    case 'image':
      return <FileImage className="file-icon image" />;
    case 'archive':
      return <FileArchive className="file-icon archive" />;
    case 'ts':
      return <FileCode2 className="file-icon ts" />;
    case 'js':
      return <FileCode2 className="file-icon js" />;
    case 'json':
      return <FileJson2 className="file-icon json" />;
    case 'style':
      return <FileType className="file-icon style" />;
    case 'markup':
      return <Code2 className="file-icon markup" />;
    case 'markdown':
      return <FileText className="file-icon markdown" />;
    case 'python':
      return <FileCode className="file-icon python" />;
    case 'go':
      return <FileCode className="file-icon go" />;
    case 'rust':
      return <FileCode className="file-icon rust" />;
    case 'jvm':
      return <FileCode className="file-icon jvm" />;
    case 'systems':
      return <FileCode className="file-icon systems" />;
    case 'sql':
      return <Database className="file-icon sql" />;
    case 'config':
      return <FileSpreadsheet className="file-icon config" />;
    case 'shell':
      return <FileTerminal className="file-icon shell" />;
    case 'text':
      return <FileText className="file-icon text" />;
    default:
      return <File className="file-icon" />;
  }
}

export const placeIcon = (place: FilePlace) =>
  place.kind === 'local' ? <Laptop /> : place.kind === 'server' ? <Server /> : <Monitor />;
