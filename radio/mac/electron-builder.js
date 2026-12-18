'use strict';
/** Versão de Mac, SEPARADA do lançamento (só Windows e Linux). Gerar: npm run dist:mac  ->  dist/mac/ */
const { win, nsis, linux, ...common } = require('../package.json').build;

module.exports = {
  ...common,
  directories: { ...common.directories, output: 'dist/mac' },
  afterPack: 'mac/adhoc-sign.js',
  mac: {
    target: [{ target: 'dmg', arch: ['arm64'] }],
    icon: 'build/icon.png',
    category: 'public.app-category.games',
    artifactName: 'NEXT-RADIO-${arch}.${ext}',
    extendInfo: { NSMicrophoneUsageDescription: 'O NEXT RADIO usa o microfone para você falar no rádio e nos canais.' },
  },
};
