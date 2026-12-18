'use strict';
/**
 * Assinatura local ("ad hoc") do app de Mac: sem nenhuma assinatura, Macs com chip Apple se recusam a abrir.
 * Não substitui a assinatura da Apple; se houver um certificado configurado, o electron-builder assina por cima.
 */
const path = require('path');
const { execFileSync } = require('child_process');

exports.default = async ({ electronPlatformName, appOutDir, packager }) => {
  if (electronPlatformName !== 'darwin') return;
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', path.join(appOutDir, `${packager.appInfo.productFilename}.app`)], { stdio: 'inherit' });
};
