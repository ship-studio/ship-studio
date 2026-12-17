/** Shared, noninteractive folder illustration used by grid and table views. */

import type { CSSProperties } from 'react';
import type { IconComponent } from '@/components/icons';

interface FolderArtworkProps {
  folderId: string;
  thumbnails: readonly (string | null)[];
  FolderIcon?: IconComponent;
}

const printPositions = [9, 24, 14, 20];
const printTops = [10, 7, 9, 8];
const printAngles = [-5, 1, 5, -1];

function hashPrint(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 0x01000193);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x7feb352d);
  hash ^= hash >>> 15;
  hash = Math.imul(hash, 0x846ca68b);
  return (hash ^ (hash >>> 16)) >>> 0;
}

export function FolderArtwork({ folderId, thumbnails, FolderIcon }: FolderArtworkProps) {
  const mirrored = (hashPrint(folderId) & 1) === 1;
  const prints = thumbnails
    .filter((thumbnail): thumbnail is string => Boolean(thumbnail))
    .slice(0, 4);

  return (
    <span className="folder-card-artwork" aria-hidden="true">
      <span className="folder-card-back" />
      {prints.length > 0 && (
        <span className="folder-card-prints">
          {prints.map((thumbnail, index) => {
            const count = prints.length;
            const ranks =
              count === 2 ? [0, 1] : count === 3 ? [0, 2, 1] : count === 4 ? [0, 3, 1, 2] : [0];
            const rank = mirrored ? count - 1 - ranks[index] : ranks[index];
            const xJitter = (hashPrint(`${folderId}:${index}:x`) % 9) - 4;
            const topJitter = (hashPrint(`${folderId}:${index}:top`) % 7) - 3;
            const angleJitter = (hashPrint(`${folderId}:${index}:angle`) % 7) - 3;
            const restingX = printPositions[index] + xJitter;
            const restingLeft = mirrored ? 35 - restingX : restingX;
            const restingAngle = printAngles[index] + angleJitter;
            const targetX = count < 2 ? restingLeft : 4 + (27 * rank) / (count - 1);
            const targetAngle = count < 2 ? restingAngle : -6 + (12 * rank) / (count - 1);

            return (
              <img
                key={index}
                className="folder-card-print"
                src={thumbnail}
                alt=""
                style={
                  {
                    '--folder-print-x': `${restingLeft}%`,
                    '--folder-print-top': `${printTops[index] + topJitter}%`,
                    '--folder-print-angle': `${restingAngle}deg`,
                    '--folder-print-spread': `${(targetX - restingLeft) / 0.65}%`,
                    '--folder-print-spread-angle': `${targetAngle - restingAngle}deg`,
                  } as CSSProperties
                }
              />
            );
          })}
        </span>
      )}
      <span className="folder-card-front">
        {FolderIcon && (
          <FolderIcon className="folder-card-icon" size={84} strokeWidth={1.9} aria-hidden="true" />
        )}
      </span>
      <span className="folder-card-outline" />
    </span>
  );
}
