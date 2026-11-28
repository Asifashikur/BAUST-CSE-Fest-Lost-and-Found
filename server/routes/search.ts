import { Router } from 'express';
import { DatabaseUnavailableError, dbQuery, withTransaction } from '../db/pool.ts';
import { type AuthRequest, requireAuth } from '../middleware/auth.ts';

export const searchRouter = Router();

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&');
}

searchRouter.get('/search/history', requireAuth, async (req: AuthRequest, res) => {
  try {
    const result = await dbQuery<{
      id: string;
      query_text: string;
      search_count: number;
      last_searched_at: string;
    }>(
      `SELECT id, query_text, search_count, last_searched_at
       FROM user_search_history
       WHERE user_id = $1
       ORDER BY last_searched_at DESC, id DESC
       LIMIT 15`,
      [req.user!.id]
    );
    res.json({ history: result.rows });
  } catch (error) {
    if (error instanceof DatabaseUnavailableError) {
      res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
      return;
    }
    console.error('Failed to load search history:', error);
    res.status(500).json({ error: 'Failed to load search history.' });
  }
});

searchRouter.delete('/search/history', requireAuth, async (req: AuthRequest, res) => {
  try {
    await dbQuery(`DELETE FROM user_search_history WHERE user_id = $1`, [req.user!.id]);
    res.json({ cleared: true, history: [] });
  } catch (error) {
    if (error instanceof DatabaseUnavailableError) {
      res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
      return;
    }
    console.error('Failed to clear search history:', error);
    res.status(500).json({ error: 'Failed to clear search history.' });
  }
});

searchRouter.delete('/search/history/:id', requireAuth, async (req: AuthRequest, res) => {
  const entryId = Number(req.params.id);
  if (!Number.isInteger(entryId)) {
    res.status(400).json({ error: 'Invalid search history entry ID.' });
    return;
  }

  try {
    await dbQuery(
      `DELETE FROM user_search_history WHERE id = $1 AND user_id = $2`,
      [entryId, req.user!.id]
    );
    const updated = await dbQuery<{
      id: string;
      query_text: string;
      search_count: number;
      last_searched_at: string;
    }>(
      `SELECT id, query_text, search_count, last_searched_at
       FROM user_search_history
       WHERE user_id = $1
       ORDER BY last_searched_at DESC, id DESC
       LIMIT 15`,
      [req.user!.id]
    );
    res.json({ history: updated.rows });
  } catch (error) {
    if (error instanceof DatabaseUnavailableError) {
      res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
      return;
    }
    console.error('Failed to delete search history item:', error);
    res.status(500).json({ error: 'Failed to remove search history entry.' });
  }
});

searchRouter.get('/search/suggestions', requireAuth, async (req: AuthRequest, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 160) : '';
  const canManageAllLost = req.user!.permissions.includes('lost_items:manage');
  const canReadLost = req.user!.permissions.includes('lost_items:read');
  const canReadFound = req.user!.permissions.includes('found_items:read');

  try {
    if (!q) {
      const historyRes = await dbQuery<{
        id: string;
        query_text: string;
        search_count: number;
        last_searched_at: string;
      }>(
        `SELECT id, query_text, search_count, last_searched_at
         FROM user_search_history
         WHERE user_id = $1
         ORDER BY last_searched_at DESC, id DESC
         LIMIT 15`,
        [req.user!.id]
      );
      res.json({
        query: '',
        historyMatches: historyRes.rows,
        itemSuggestions: [],
      });
      return;
    }

    const likePattern = `%${escapeLike(q.toLowerCase())}%`;

    const [historyRes, itemRes] = await Promise.all([
      dbQuery<{
        id: string;
        query_text: string;
        search_count: number;
        last_searched_at: string;
      }>(
        `SELECT id, query_text, search_count, last_searched_at
         FROM user_search_history
         WHERE user_id = $1
           AND normalized_query LIKE $2 ESCAPE '\\'
         ORDER BY last_searched_at DESC, id DESC
         LIMIT 6`,
        [req.user!.id, likePattern]
      ),
      dbQuery<{ suggestion: string; source: string }>(
        `SELECT DISTINCT suggestion, source
         FROM (
           SELECT fi.title AS suggestion, 'found_item' AS source
           FROM found_items fi
           JOIN item_categories ic ON ic.id = fi.category_id
           WHERE $1::boolean = TRUE
             AND (
               LOWER(fi.title) LIKE $2 ESCAPE '\\'
               OR LOWER(COALESCE(fi.brand, '')) LIKE $2 ESCAPE '\\'
               OR LOWER(COALESCE(fi.custom_category, '')) LIKE $2 ESCAPE '\\'
               OR LOWER(ic.name) LIKE $2 ESCAPE '\\'
             )
           UNION
           SELECT li.title AS suggestion, 'lost_item' AS source
           FROM lost_items li
           JOIN item_categories ic ON ic.id = li.category_id
           WHERE $3::boolean = TRUE
             AND ($4::boolean = TRUE OR li.reporter_user_id = $5)
             AND (
               LOWER(li.title) LIKE $2 ESCAPE '\\'
               OR LOWER(COALESCE(li.brand, '')) LIKE $2 ESCAPE '\\'
               OR LOWER(COALESCE(li.custom_category, '')) LIKE $2 ESCAPE '\\'
               OR LOWER(ic.name) LIKE $2 ESCAPE '\\'
             )
           UNION
           SELECT COALESCE(fi.custom_category, ic.name) AS suggestion, 'category' AS source
           FROM found_items fi
           JOIN item_categories ic ON ic.id = fi.category_id
           WHERE $1::boolean = TRUE
             AND LOWER(COALESCE(fi.custom_category, ic.name)) LIKE $2 ESCAPE '\\'
         ) s
         ORDER BY suggestion ASC
         LIMIT 8`,
        [canReadFound, likePattern, canReadLost, canManageAllLost, req.user!.id]
      ),
    ]);

    res.json({
      query: q,
      historyMatches: historyRes.rows,
      itemSuggestions: itemRes.rows,
    });
  } catch (error) {
    if (error instanceof DatabaseUnavailableError) {
      res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
      return;
    }
    console.error('Failed to fetch search suggestions:', error);
    res.status(500).json({ error: 'Failed to load search suggestions.' });
  }
});

searchRouter.get('/search', requireAuth, async (req: AuthRequest, res) => {
  const rawQuery = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const queryText = rawQuery.slice(0, 160);
  const recordHistory = req.query.recordHistory !== 'false';
  const canReadLost = req.user!.permissions.includes('lost_items:read');
  const canManageAllLost = req.user!.permissions.includes('lost_items:manage');
  const canReadFound = req.user!.permissions.includes('found_items:read');
  const canInspectHidden = req.user!.permissions.includes('found_items:inspect');

  try {
    const payload = await withTransaction(async (client) => {
      if (queryText.length > 0 && recordHistory) {
        const normalized = queryText.toLowerCase();
        await client.query(
          `INSERT INTO user_search_history (
             user_id, query_text, normalized_query, search_count, last_searched_at
           ) VALUES ($1, $2, $3, 1, NOW())
           ON CONFLICT (user_id, normalized_query) DO UPDATE
             SET query_text = EXCLUDED.query_text,
                 search_count = user_search_history.search_count + 1,
                 last_searched_at = NOW()`,
          [req.user!.id, queryText, normalized]
        );
      }

      const likePattern = queryText.length > 0 ? `%${escapeLike(queryText.toLowerCase())}%` : null;

      const lostItems = canReadLost
        ? (
            await client.query(
              `SELECT
                 li.id, li.reference_code, li.reporter_user_id, li.category_id,
                 ic.code AS category_code, ic.name AS category_name, li.custom_category,
                 li.last_seen_location_id, loc.name AS location_name,
                 li.title, li.description, li.brand, li.color, li.distinctive_marks,
                 li.lost_at, li.status, li.created_at, li.updated_at,
                 u.full_name AS reporter_name
               FROM lost_items li
               JOIN item_categories ic ON ic.id = li.category_id
               JOIN locations loc ON loc.id = li.last_seen_location_id
               JOIN users u ON u.id = li.reporter_user_id
               WHERE ($1::boolean = TRUE OR li.reporter_user_id = $2)
                 AND (
                   $3::text IS NULL
                   OR LOWER(li.reference_code) LIKE $3 ESCAPE '\\'
                   OR LOWER(li.title) LIKE $3 ESCAPE '\\'
                   OR LOWER(li.description) LIKE $3 ESCAPE '\\'
                   OR LOWER(COALESCE(li.brand, '')) LIKE $3 ESCAPE '\\'
                   OR LOWER(COALESCE(li.color, '')) LIKE $3 ESCAPE '\\'
                   OR LOWER(COALESCE(li.distinctive_marks, '')) LIKE $3 ESCAPE '\\'
                   OR LOWER(ic.name) LIKE $3 ESCAPE '\\'
                   OR LOWER(COALESCE(li.custom_category, '')) LIKE $3 ESCAPE '\\'
                   OR LOWER(loc.name) LIKE $3 ESCAPE '\\'
                 )
               ORDER BY li.created_at DESC
               LIMIT 50`,
              [canManageAllLost, req.user!.id, likePattern]
            )
          ).rows
        : [];

      const foundItems = canReadFound
        ? (
            await client.query(
              `SELECT
                 fi.id, fi.reference_code, fi.category_id, ic.code AS category_code,
                 ic.name AS category_name, fi.custom_category,
                 fi.found_location_id, fl.name AS found_location_name,
                 fi.custody_location_id, cl.name AS custody_location_name,
                 fi.title, fi.description, fi.brand, fi.color,
                 CASE WHEN $1::boolean THEN fi.hidden_identifying_detail ELSE NULL END AS hidden_identifying_detail,
                 fi.found_at, fi.status, fi.created_at, fi.updated_at
               FROM found_items fi
               JOIN item_categories ic ON ic.id = fi.category_id
               JOIN locations fl ON fl.id = fi.found_location_id
               JOIN locations cl ON cl.id = fi.custody_location_id
               WHERE (
                 $2::text IS NULL
                 OR LOWER(fi.reference_code) LIKE $2 ESCAPE '\\'
                 OR LOWER(fi.title) LIKE $2 ESCAPE '\\'
                 OR LOWER(fi.description) LIKE $2 ESCAPE '\\'
                 OR LOWER(COALESCE(fi.brand, '')) LIKE $2 ESCAPE '\\'
                 OR LOWER(COALESCE(fi.color, '')) LIKE $2 ESCAPE '\\'
                 OR LOWER(ic.name) LIKE $2 ESCAPE '\\'
                 OR LOWER(COALESCE(fi.custom_category, '')) LIKE $2 ESCAPE '\\'
                 OR LOWER(fl.name) LIKE $2 ESCAPE '\\'
                 OR LOWER(cl.name) LIKE $2 ESCAPE '\\'
               )
               ORDER BY fi.created_at DESC
               LIMIT 50`,
              [canInspectHidden, likePattern]
            )
          ).rows
        : [];

      const historyRes = await client.query<{
        id: string;
        query_text: string;
        search_count: number;
        last_searched_at: string;
      }>(
        `SELECT id, query_text, search_count, last_searched_at
         FROM user_search_history
         WHERE user_id = $1
         ORDER BY last_searched_at DESC, id DESC
         LIMIT 15`,
        [req.user!.id]
      );

      return {
        query: queryText,
        lostItems,
        foundItems,
        history: historyRes.rows,
      };
    });

    res.json(payload);
  } catch (error) {
    if (error instanceof DatabaseUnavailableError) {
      res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
      return;
    }
    console.error('Search execution failed:', error);
    res.status(500).json({ error: 'Search failed.' });
  }
});
