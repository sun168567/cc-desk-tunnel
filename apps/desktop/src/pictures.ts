import { toolPictures, type ToolPicture } from '@cc-desk-tunnel/protocol';
import type { T } from './i18n.ts';
export { toolPictures, type ToolPicture };
export const pictureUrl = (picture: ToolPicture) => `data:${picture.type};base64,${picture.data}`;
// What stands for a picture in text: its type and about how large it is.
export const pictureNote = (t: T, picture: ToolPicture) =>
  t('session:picture.note', {
    type: picture.type,
    size: Math.max(1, Math.round((picture.data.length * 3) / 4 / 1024)),
  });
