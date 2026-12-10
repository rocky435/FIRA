// @ts-check

/**
 * Only the master account (User.isMasterAdmin) passes. Unlike roleGuard there
 * is no fallback: an admin without the flag is refused, whatever their level.
 *
 * @type {import('express').RequestHandler}
 */
function masterOnly(req, res, next) {
    const user = /** @type {any} */ (req).user;
    if (!user || user.isMasterAdmin !== true) {
        return res.status(403).json({ error: 'Only the master account can do this' });
    }
    next();
}

module.exports = masterOnly;
