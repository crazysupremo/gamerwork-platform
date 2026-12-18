'use strict';
/** NEXT RADIO rodando sozinho (npm start) ou embutido no app desktop. */
const http = require('http');
const express = require('express');
const { attach, users, CODE_TALK, CODE_LISTEN } = require('./radio');

const PORT = Number(process.env.PORT) || 3100;
const app = express();
const server = http.createServer(app);
const io = attach({ app, server });

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`NEXT RADIO em http://localhost:${PORT}`);
    console.log(`Código para FALAR: ${CODE_TALK}   |   Código para só OUVIR: ${CODE_LISTEN}`);
  });
}

module.exports = { server, io, users };
