'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const os = require('os');
const path = require('path');
const {createRequire} = require('module');
const common = require('ep_etherpad-lite/tests/backend/common');
const settings = require('ep_etherpad-lite/node/utils/Settings');
const randomString = require('ep_etherpad-lite/static/js/pad_utils').randomString;

// Resolve @aws-sdk/client-s3 the same way the plugin's stream_upload does, so
// the stub below patches the copy the server actually uses.
const pluginRequire = createRequire(path.join(__dirname, '..', '..', '..', '..', 'index.js'));
const streamUploadRequire = createRequire(pluginRequire.resolve('stream_upload'));
const {S3Client} = streamUploadRequire('@aws-sdk/client-s3');

// Smallest valid PNG (1x1 pixel).
const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
    'base64');

describe(__filename, function () {
  let agent;
  let padID;
  let backup;
  let tmpDir;

  before(async function () { agent = await common.init(); });

  beforeEach(async function () {
    padID = randomString(10);
    backup = settings.ep_image_upload;
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ep_image_upload-'));
  });

  afterEach(async function () {
    settings.ep_image_upload = backup;
    await fs.promises.rm(tmpDir, {recursive: true, force: true});
  });

  const upload = (filename, contentType) => agent
      .post(`/p/${padID}/pluginfw/ep_image_upload/upload`)
      .attach('file', png, {filename, contentType});

  describe('local storage', function () {
    beforeEach(async function () {
      settings.ep_image_upload = {
        storage: {
          type: 'local',
          baseFolder: tmpDir,
          baseURL: 'http://example.com/images/',
        },
        fileTypes: ['jpeg', 'jpg', 'bmp', 'gif', 'png'],
        maxFileSize: 5000000,
      };
    });

    it('writes the file under baseFolder/padId and returns its URL', async function () {
      const res = await upload('red.png', 'image/png').expect(201);
      const prefix = `http://example.com/images/${padID}/`;
      assert.equal(typeof res.body, 'string');
      assert(res.body.startsWith(prefix), res.body);
      assert(res.body.endsWith('.png'), res.body);
      const saved = path.join(tmpDir, padID, res.body.slice(prefix.length));
      assert.deepEqual(await fs.promises.readFile(saved), png);
    });

    it('answers 403 fileType for a file type that is not allowed', async function () {
      const res = await upload('notes.txt', 'text/plain').expect(403);
      assert.equal(res.body.type, 'fileType');
      const padDir = path.join(tmpDir, padID);
      const files = fs.existsSync(padDir) ? await fs.promises.readdir(padDir) : [];
      assert.deepEqual(files, []);
    });
  });

  describe('S3 storage', function () {
    let originalSend;
    let sent;

    beforeEach(async function () {
      settings.ep_image_upload = {
        storage: {
          type: 'S3',
          accessKeyId: 'test-access-key',
          secretAccessKey: 'test-secret-key',
          region: 'eu-west-1',
          bucket: 'test-bucket',
        },
        fileTypes: ['jpeg', 'jpg', 'bmp', 'gif', 'png'],
        maxFileSize: 5000000,
      };
      sent = [];
      originalSend = S3Client.prototype.send;
      S3Client.prototype.send = async function (command) {
        const input = {...command.input};
        if (input.Body && typeof input.Body !== 'string' && !Buffer.isBuffer(input.Body)) {
          input.Body = Buffer.from(input.Body);
        }
        sent.push({name: command.constructor.name, input});
        return {ETag: '"stub-etag"'};
      };
    });

    afterEach(async function () {
      S3Client.prototype.send = originalSend;
    });

    it('puts the object with SDK v3 and returns its URL', async function () {
      const res = await upload('red.png', 'image/png').expect(201);
      assert.equal(sent.length, 1, JSON.stringify(sent.map((c) => c.name)));
      const [{name, input}] = sent;
      assert.equal(name, 'PutObjectCommand');
      assert.equal(input.Bucket, 'test-bucket');
      assert.equal(input.ACL, 'public-read');
      assert.match(input.Key, new RegExp(`^${padID}/[0-9a-f-]{36}\\.png$`));
      assert.deepEqual(Buffer.from(input.Body), png);
      assert.equal(typeof res.body, 'string');
      assert(res.body.includes('test-bucket'), res.body);
      assert(res.body.endsWith(input.Key), res.body);
    });
  });
});
