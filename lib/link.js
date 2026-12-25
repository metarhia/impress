'use strict';

const { MetacomPeer } = require('metacom');

const { wt } = require('./deps.js');

// Both ends of a thread link are of the Metacom of Impress, also when the
// application has a copy of its own
const port = wt.workerData?.port ?? null;
const peer = port ? new MetacomPeer({ port }) : null;

module.exports = { peer };
