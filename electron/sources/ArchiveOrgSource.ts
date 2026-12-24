import axios from 'axios';
import { VideoSource } from '../SourceManager';
import { SeriesMetadata, EpisodeMetadata } from '../../src/types/sources';

interface AdvancedSearchDoc {
  identifier?: string;
  title?: string | string[];
  description?: string | string[];
}

interface MetadataFile {
  name?: string;
  format?: string;
  size?: string;
  source?: string;
  title?: string;
}

const VIDEO_EXTENSIONS = /\.(mp4|m4v|mkv|webm|ogv|avi|mov|mpe?g|wmv|flv)$/i;
const VIDEO_FORMATS = /(mpeg4|h\.264|matroska|ogg video|webm|quicktime|cinepack|avi|mpeg2|mpeg1|windows media)/i;

/** Pull SxxEyy (or "Episode 12") out of a file name so series land in the right season folder. */
export function parseEpisodeNumbers(name: string): { season?: number; episode?: number } {
  const sxe = /s(\d{1,2})[ ._-]?e(\d{1,3})/i.exec(name);
  if (sxe) return { season: parseInt(sxe[1], 10), episode: parseInt(sxe[2], 10) };
  const x = /\b(\d{1,2})x(\d{2,3})\b/i.exec(name);
  if (x) return { season: parseInt(x[1], 10), episode: parseInt(x[2], 10) };
  const ep = /\b(?:ep|episode)[ ._-]?(\d{1,3})\b/i.exec(name);
  if (ep) return { episode: parseInt(ep[1], 10) };
  return {};
}

function firstString(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

function stripHtml(text: string): string {
  return text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function encodePath(name: string): string {
  return name.split('/').map(encodeURIComponent).join('/');
}

/**
 * Internet Archive through its documented JSON APIs (advancedsearch and
 * metadata) instead of scraping the search page HTML, which changes without
 * notice and had stopped matching the old ".item-ia" selectors.
 */
export class ArchiveOrgSource implements VideoSource {
  readonly id = 'archive-org';
  readonly name = 'Archive.org';
  private baseUrl = 'https://archive.org';

  async search(query: string): Promise<SeriesMetadata[]> {
    try {
      const trimmed = query.trim();
      const browsing = trimmed === '' || trimmed === '*';
      // With no query, show the curated public-domain film collections.
      const q = browsing
        ? 'mediatype:(movies) AND collection:(prelinger OR feature_films OR classic_tv)'
        : `(${trimmed}) AND mediatype:(movies)`;

      const response = await axios.get(`${this.baseUrl}/advancedsearch.php`, {
        params: {
          q,
          'fl[]': ['identifier', 'title', 'description'],
          'sort[]': browsing ? 'downloads desc' : undefined,
          rows: 50,
          page: 1,
          output: 'json',
        },
        timeout: 20000,
      });

      const docs: AdvancedSearchDoc[] = response.data?.response?.docs ?? [];
      const results: SeriesMetadata[] = [];

      for (const doc of docs) {
        const title = firstString(doc.title).trim();
        if (!doc.identifier || !title) continue;
        const description = stripHtml(firstString(doc.description));
        results.push({
          id: doc.identifier,
          title,
          description: description.length > 300 ? `${description.slice(0, 297)}...` : description,
          thumbnail: `${this.baseUrl}/services/img/${encodeURIComponent(doc.identifier)}`,
          seasons: [],
          sourceId: this.id,
        });
      }

      return results;
    } catch (error) {
      console.error('Archive.org search error:', error);
      return [];
    }
  }

  async getSeasonLinks(seriesId: string): Promise<{ number: number; url: string }[]> {
    return [{ number: 1, url: `${this.baseUrl}/details/${encodeURIComponent(seriesId)}` }];
  }

  async getEpisodes(seriesId: string, seasonNumber: number): Promise<EpisodeMetadata[]> {
    try {
      const response = await axios.get(`${this.baseUrl}/metadata/${encodeURIComponent(seriesId)}`, { timeout: 20000 });
      const files: MetadataFile[] = Array.isArray(response.data?.files) ? response.data.files : [];

      const videos = files.filter(
        (f): f is MetadataFile & { name: string } =>
          typeof f.name === 'string' && (VIDEO_EXTENSIONS.test(f.name) || VIDEO_FORMATS.test(f.format ?? ''))
      );

      // Items usually hold the uploaded original plus smaller copies the
      // archive made from it. Offer the originals so each episode shows once.
      const originals = videos.filter((f) => f.source === 'original');
      const chosen = (originals.length > 0 ? originals : videos).sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
      );

      return chosen.map((file, index) => {
        const parsed = parseEpisodeNumbers(file.name);
        const size = file.size ? parseInt(file.size, 10) : NaN;
        return {
          id: `${seriesId}/${file.name}`,
          title: file.title?.trim() || file.name.replace(/\.[^.]+$/, ''),
          season: parsed.season ?? seasonNumber,
          number: parsed.episode ?? index + 1,
          downloadUrl: `${this.baseUrl}/download/${encodeURIComponent(seriesId)}/${encodePath(file.name)}`,
          fileSize: Number.isFinite(size) ? size : undefined,
          sourceId: this.id,
        };
      });
    } catch (error) {
      console.error('Archive.org getEpisodes error:', error);
      return [];
    }
  }

  async getDownloadUrl(episodeId: string): Promise<string> {
    const slash = episodeId.indexOf('/');
    if (slash === -1) return `${this.baseUrl}/download/${encodeURIComponent(episodeId)}`;
    const identifier = episodeId.slice(0, slash);
    const file = episodeId.slice(slash + 1);
    return `${this.baseUrl}/download/${encodeURIComponent(identifier)}/${encodePath(file)}`;
  }
}
