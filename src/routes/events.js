const express  = require('express');
const router   = express.Router();
const bcrypt   = require('bcrypt');
const db       = require('../db/client');
const { requireAdmin, requireManager, requireUser, issueVisitorToken } = require('../middleware/auth');
const { validateUuid } = require('../middleware/validateUuid');
const { ensureBucket, deleteBucket } = require('../services/rustfs');

/**
 * POST /events
 * Manager or Admin creates a new event — creates a RustFS bucket.
 * Face isolation is handled via CompreFace subject prefixing (no per-event app needed).
 * Body: { name: string, bucketName: string }
 */
router.post('/', requireManager, async (req, res) => {
  const { name, bucketName, isCollaborative = false } = req.body;

  if (!name || !bucketName) {
    return res.status(400).json({ error: 'name and bucketName are required' });
  }

  if (!/^[a-z0-9-]+$/.test(bucketName)) {
    return res.status(400).json({ error: 'bucketName must be lowercase alphanumeric with hyphens only' });
  }

  try {
    await ensureBucket(bucketName);

    const ownerId = req.user?.userId || null;

    const result = await db.query(
      'INSERT INTO events (name, bucket_name, owner_id, is_collaborative) VALUES ($1, $2, $3, $4) RETURNING *',
      [name, bucketName, ownerId, !!isCollaborative]
    );

    const event = result.rows[0];

    // If a manager created it, grant them access so it shows up in their list
    if (req.userRole === 'manager' && ownerId) {
      await db.query(
        `INSERT INTO event_access (user_id, event_id, can_upload, can_delete, can_manage)
         VALUES ($1, $2, true, true, true)`,
        [ownerId, event.id]
      );
    }

    res.status(201).json(event);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'An event with that bucket name already exists' });
    }
    console.error('Create event error:', err.message);
    res.status(500).json({ error: 'Failed to create event' });
  }
});

/**
 * GET /events
 * Admin lists all events, enriched with owner name and photo count.
 */
router.get('/', requireAdmin, async (req, res) => {
  try {
    const result = await db.query(`
      SELECT
        e.id, e.name, e.bucket_name, e.compreface_app_id, e.recognition_api_key,
        e.detection_api_key, e.owner_id, e.jpeg_quality, e.is_collaborative,
        e.allow_client_download, e.allow_visitor_download,
        e.allow_paid_download, e.price_per_photo, e.created_at,

        u.display_name AS owner_name,
        u.username     AS owner_username,
        COALESCE(ic.photo_count, 0) AS photo_count
      FROM events e
      LEFT JOIN users u ON u.id = e.owner_id
      LEFT JOIN (
        SELECT event_id, COUNT(*) AS photo_count
        FROM indexed_photos
        GROUP BY event_id
      ) ic ON ic.event_id = e.id
      ORDER BY e.created_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('List events error:', err.message);
    res.status(500).json({ error: 'Failed to list events' });
  }
});

/**
 * GET /events/my
 * Manager lists their assigned events (via event_access table).
 * Admin gets all events.
 */
router.get('/my', requireUser, async (req, res) => {
  try {
    let result;
    if (req.userRole === 'admin') {
      result = await db.query(
        `SELECT id, name, bucket_name, compreface_app_id, recognition_api_key,
                detection_api_key, owner_id, jpeg_quality, is_collaborative,
                allow_client_download, allow_visitor_download,
                allow_paid_download, price_per_photo, created_at
         FROM events ORDER BY created_at DESC`
      );
    } else {
      result = await db.query(
        `SELECT e.id, e.name, e.bucket_name, e.compreface_app_id, e.recognition_api_key,
                e.detection_api_key, e.owner_id, e.jpeg_quality, e.is_collaborative,
                e.allow_client_download, e.allow_visitor_download,
                e.allow_paid_download, e.price_per_photo, e.created_at
         FROM events e
         JOIN event_access ea ON ea.event_id = e.id
         WHERE ea.user_id = $1
         ORDER BY e.created_at DESC`,
        [req.user.userId]
      );
    }
    res.json(result.rows);
  } catch (err) {
    console.error('List my events error:', err.message);
    res.status(500).json({ error: 'Failed to list events' });
  }
});

/**
 * DELETE /events/:eventId
 * Admin-only: Permanently deletes an event, its RustFS bucket, and all Postgres records.
 * Protected by both x-admin-key and x-delete-key headers.
 */
router.delete('/:eventId', requireAdmin, validateUuid('eventId'), async (req, res) => {
  const deleteKey = req.headers['x-delete-key'];
  if (!deleteKey || deleteKey !== process.env.DELETE_API_KEY) {
    return res.status(401).json({ error: 'Unauthorized — invalid delete key' });
  }

  const { eventId } = req.params;

  try {
    const eventResult = await db.query('SELECT * FROM events WHERE id = $1', [eventId]);
    if (eventResult.rows.length === 0) {
      return res.status(404).json({ error: 'Event not found' });
    }
    const event = eventResult.rows[0];

    // 1. Delete from Postgres FIRST (atomic — cascades to indexed_photos, photo_favorites, event_access).
    //    If this fails, nothing is lost. If it succeeds, the DB is clean regardless of what RustFS does.
    await db.query('DELETE FROM events WHERE id = $1', [eventId]);

    // 2. Delete RustFS bucket + all objects (best-effort — external system, not transactional).
    //    Failure here is logged but does not roll back the DB delete.
    //    An orphaned bucket can be cleaned up manually if needed.
    try {
      await deleteBucket(event.bucket_name);
    } catch (fsErr) {
      console.warn('[admin-delete] RustFS bucket delete failed (DB already cleaned up):', fsErr.message);
    }

    res.json({ deleted: true, eventId });
  } catch (err) {
    console.error('Delete event error:', err.message);
    res.status(500).json({ error: 'Failed to delete event' });
  }
});

/**
 * DELETE /events/:eventId/manager-delete
 * Manager self-service event deletion.
 * Requires the manager's own password for confirmation.
 * Steps:
 *   1. Verify manager has access to the event
 *   2. Verify manager's password via bcrypt
 *   3. Delete client users exclusively linked to this event
 *   4. Delete RustFS bucket + all objects
 *   5. Delete event from Postgres (cascades to indexed_photos, photo_favorites, event_access)
 */
router.delete('/:eventId/manager-delete', requireManager, validateUuid('eventId'), async (req, res) => {
  const { eventId } = req.params;
  const { password } = req.body;
  const userId = req.user?.userId;

  if (!password) {
    return res.status(400).json({ error: 'Password is required to confirm deletion' });
  }

  try {
    // 1. Verify manager has access to this event
    const accessResult = await db.query(
      'SELECT 1 FROM event_access WHERE user_id = $1 AND event_id = $2',
      [userId, eventId]
    );
    if (accessResult.rows.length === 0) {
      return res.status(403).json({ error: 'You do not have access to this event' });
    }

    // 2. Verify manager's own password
    const userResult = await db.query(
      'SELECT id, password_hash FROM users WHERE id = $1',
      [userId]
    );
    if (userResult.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    const passwordValid = await bcrypt.compare(password, userResult.rows[0].password_hash);
    if (!passwordValid) {
      return res.status(401).json({ error: 'Incorrect password — deletion cancelled' });
    }

    // 3. Get event info
    const eventResult = await db.query('SELECT * FROM events WHERE id = $1', [eventId]);
    if (eventResult.rows.length === 0) {
      return res.status(404).json({ error: 'Event not found' });
    }
    const event = eventResult.rows[0];

    // 4+5. Wrap all DB deletes in a transaction:
    //   a. Delete client users exclusively linked to this event
    //   b. Delete the event (cascades to indexed_photos, photo_favorites, event_access)
    // If anything fails, the entire DB state rolls back cleanly.
    await db.query('BEGIN');
    try {
      const exclusiveClientsResult = await db.query(
        `SELECT u.id FROM users u
         JOIN event_access ea ON ea.user_id = u.id
         WHERE u.role = 'user' AND ea.event_id = $1
         AND (
           SELECT COUNT(*) FROM event_access ea2 WHERE ea2.user_id = u.id
         ) = 1`,
        [eventId]
      );
      for (const client of exclusiveClientsResult.rows) {
        await db.query('DELETE FROM users WHERE id = $1', [client.id]);
        console.log(`[manager-delete] Deleted exclusive client user: ${client.id}`);
      }

      await db.query('DELETE FROM events WHERE id = $1', [eventId]);
      await db.query('COMMIT');
      console.log(`[manager-delete] DB transaction committed — event ${eventId} deleted by manager ${userId}`);
    } catch (txErr) {
      await db.query('ROLLBACK');
      console.error('[manager-delete] Transaction rolled back:', txErr.message);
      throw txErr;
    }

    // 6. Delete RustFS bucket + all objects (best-effort — external, not transactional).
    //    DB is already clean at this point. An orphaned bucket can be cleaned manually.
    try {
      await deleteBucket(event.bucket_name);
      console.log(`[manager-delete] Deleted RustFS bucket: ${event.bucket_name}`);
    } catch (fsErr) {
      console.warn(`[manager-delete] RustFS bucket delete failed (DB already cleaned up):`, fsErr.message);
    }

    res.json({ deleted: true, eventId, bucketName: event.bucket_name });
  } catch (err) {
    console.error('Manager delete event error:', err.message);
    res.status(500).json({ error: 'Failed to delete event' });
  }
});

/**
 * GET /events/:eventId
 * Manager fetches event metadata only (no photos) — used for instant event open.
 * Photos are fetched separately on demand via GET /events/:eventId/photos.
 */
router.get('/:eventId', requireManager, validateUuid('eventId'), async (req, res) => {
  const { eventId } = req.params;
  const userId = req.user?.userId;

  try {
    // Verify manager has access (admin bypass)
    if (req.userRole !== 'admin') {
      const access = await db.query(
        'SELECT 1 FROM event_access WHERE user_id = $1 AND event_id = $2',
        [userId, eventId]
      );
      if (!access.rows.length) return res.status(403).json({ error: 'No access to this event' });
    }

    const result = await db.query(
      `SELECT id, name, bucket_name, jpeg_quality, is_collaborative,
              allow_client_download, allow_visitor_download,
              allow_paid_download, price_per_photo, created_at
       FROM events WHERE id = $1`,
      [eventId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Event not found' });

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Get event error:', err.message);
    res.status(500).json({ error: 'Failed to load event' });
  }
});

/**
 * GET /events/:eventId/clients
 * Returns any clients explicitly linked to this event (used by managers).
 */

router.get('/:eventId/clients', requireManager, validateUuid('eventId'), async (req, res) => {
  const { eventId } = req.params;

  try {
    const result = await db.query(
      `SELECT u.id, u.username, u.display_name, u.created_at
       FROM users u
       JOIN event_access ea ON u.id = ea.user_id
       WHERE ea.event_id = $1 AND u.role = 'user'
       ORDER BY ea.granted_at DESC`,
      [eventId]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('List event clients error:', err.message);
    res.status(500).json({ error: 'Failed to list clients' });
  }
});

/**
 * GET /events/:eventId/token
 * Visitor entry point — issues a short-lived JWT for the event.
 */
router.get('/:eventId/token', validateUuid('eventId'), async (req, res) => {
  const { eventId } = req.params;
  try {
    const result = await db.query(
      `SELECT id, name, is_collaborative, jpeg_quality,
              allow_client_download, allow_visitor_download
       FROM events WHERE id = $1`,
      [eventId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Event not found' });
    }
    const event = result.rows[0];
    const jpegQuality = event.jpeg_quality ?? 82;
    // For collaborative events, return the flag so the visitor page shows the login gate
    // instead of issuing an anonymous visitor token.
    if (event.is_collaborative) {
      return res.json({
        isCollaborative: true,
        event: {
          id: event.id,
          name: event.name,
          jpeg_quality: jpegQuality,
          allow_visitor_download: event.allow_visitor_download,
        }
      });
    }
    const token = issueVisitorToken(eventId);
    res.json({
      token,
      isCollaborative: false,
      event: {
        id: event.id,
        name: event.name,
        jpeg_quality: jpegQuality,
        allow_visitor_download: event.allow_visitor_download,
      }
    });
  } catch (err) {
    console.error('Token issue error:', err.message);
    res.status(500).json({ error: 'Failed to issue token' });
  }
});

/**
/**
 * PATCH /events/:eventId/download-permissions
 * Manager enables/disables download flags and paid-download settings.
 * Enforces mutual exclusion: allowClientDownload and allowPaidDownload cannot both be true.
 *
 * Body: {
 *   allowClientDownload?:  boolean,
 *   allowVisitorDownload?: boolean,
 *   allowPaidDownload?:    boolean,
 *   pricePerPhoto?:        number (required when allowPaidDownload=true, min 1)
 * }
 */
router.patch('/:eventId/download-permissions', requireManager, validateUuid('eventId'), async (req, res) => {
  const { eventId } = req.params;
  const { allowClientDownload, allowVisitorDownload, allowPaidDownload, pricePerPhoto } = req.body;
  const userId = req.user?.userId;

  const allUndefined = [allowClientDownload, allowVisitorDownload, allowPaidDownload, pricePerPhoto]
    .every(v => v === undefined);
  if (allUndefined) {
    return res.status(400).json({ error: 'At least one permission field is required' });
  }
  if (allowClientDownload  !== undefined && typeof allowClientDownload  !== 'boolean')
    return res.status(400).json({ error: 'allowClientDownload must be a boolean' });
  if (allowVisitorDownload !== undefined && typeof allowVisitorDownload !== 'boolean')
    return res.status(400).json({ error: 'allowVisitorDownload must be a boolean' });
  if (allowPaidDownload    !== undefined && typeof allowPaidDownload    !== 'boolean')
    return res.status(400).json({ error: 'allowPaidDownload must be a boolean' });

  // Paid download requires a valid price
  if (allowPaidDownload === true) {
    const price = parseFloat(pricePerPhoto);
    if (!pricePerPhoto || isNaN(price) || price < 1) {
      return res.status(400).json({ error: 'pricePerPhoto must be a number ≥ 1 when allowPaidDownload is true' });
    }
  }

  try {
    if (req.userRole !== 'admin') {
      const access = await db.query(
        'SELECT 1 FROM event_access WHERE user_id = $1 AND event_id = $2',
        [userId, eventId]
      );
      if (!access.rows.length) return res.status(403).json({ error: 'No access to this event' });
    }

    const updates = [];
    const values  = [];

    // Mutual exclusion: turning ON one disables the other
    let effectiveClientDownload  = allowClientDownload;
    let effectivePaidDownload    = allowPaidDownload;

    if (allowPaidDownload === true)   effectiveClientDownload = false;  // paid overrides free
    if (allowClientDownload === true) effectivePaidDownload   = false;  // free overrides paid

    if (effectiveClientDownload !== undefined) {
      values.push(effectiveClientDownload);
      updates.push(`allow_client_download = $${values.length}`);
    }
    if (allowVisitorDownload !== undefined) {
      values.push(allowVisitorDownload);
      updates.push(`allow_visitor_download = $${values.length}`);
    }
    if (effectivePaidDownload !== undefined) {
      values.push(effectivePaidDownload);
      updates.push(`allow_paid_download = $${values.length}`);
    }
    if (pricePerPhoto !== undefined) {
      const price = parseFloat(pricePerPhoto);
      if (isNaN(price) || price < 1) return res.status(400).json({ error: 'pricePerPhoto must be ≥ 1' });
      values.push(price);
      updates.push(`price_per_photo = $${values.length}`);
    }
    // If paid turned off, clear the price
    if (effectivePaidDownload === false && allowPaidDownload === false) {
      updates.push(`price_per_photo = NULL`);
    }

    values.push(eventId);
    const result = await db.query(
      `UPDATE events SET ${updates.join(', ')}
       WHERE id = $${values.length}
       RETURNING allow_client_download, allow_visitor_download, allow_paid_download, price_per_photo`,
      values
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Event not found' });

    res.json({ success: true, ...result.rows[0] });
  } catch (err) {
    console.error('Set download permissions error:', err.message);
    res.status(500).json({ error: 'Failed to update download permissions' });
  }
});



/**
 * PATCH /events/:eventId/quality
 * Manager sets the JPEG quality for an event (Premium feature).
 * Quality = null resets to the system default (env UPLOAD_JPEG_QUALITY or 82).
 * Takes effect on the NEXT upload to that event — existing photos are not re-processed.
 *
 * Body: { quality: 0–100 | null }
 */
router.patch('/:eventId/quality', requireManager, validateUuid('eventId'), async (req, res) => {
  const { eventId } = req.params;
  const { quality } = req.body;
  const userId = req.user?.userId;

  // Validate quality value
  if (quality !== null && quality !== undefined) {
    const q = parseInt(quality, 10);
    if (isNaN(q) || q < 0 || q > 100) {
      return res.status(400).json({ error: 'quality must be an integer 0–100 or null' });
    }
  }

  try {
    // Managers must have event access AND the premium compression feature
    if (req.userRole !== 'admin') {
      const access = await db.query(
        'SELECT 1 FROM event_access WHERE user_id = $1 AND event_id = $2',
        [userId, eventId]
      );
      if (!access.rows.length) {
        return res.status(403).json({ error: 'No access to this event' });
      }
      const userRow = await db.query(
        'SELECT feature_manual_compression FROM users WHERE id = $1',
        [userId]
      );
      if (!userRow.rows[0]?.feature_manual_compression) {
        return res.status(403).json({
          error: 'Manual compression is not enabled for your account. Contact the administrator.',
          upgradeRequired: true,
        });
      }
    }

    const effectiveQuality = (quality !== null && quality !== undefined)
      ? parseInt(quality, 10)
      : null;

    await db.query(
      'UPDATE events SET jpeg_quality = $1 WHERE id = $2',
      [effectiveQuality, eventId]
    );

    res.json({ success: true, jpeg_quality: effectiveQuality });
  } catch (err) {
    console.error('Set event quality error:', err.message);
    res.status(500).json({ error: 'Failed to set quality' });
  }
});

module.exports = router;
