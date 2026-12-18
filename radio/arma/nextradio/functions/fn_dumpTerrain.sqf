/*
  NEXT RADIO — copia o RELEVO do mapa atual para o log (.rpt), uma vez por mapa.
  Rode no Console de Debug (editor ou missão):   [100] spawn NXR_fnc_dumpTerrain;
  O argumento é o tamanho da célula em metros (100 = bom equilíbrio; 50 = mais fino e mais lento).
  Depois converta com:  node tools/rpt-to-terrain.js <caminho do .rpt>
*/
params [["_cell", 100]];
if (!hasInterface) exitWith {};
_cell = (_cell max 25) min 400;

private _size = worldSize;
private _n = floor (_size / _cell) + 1;
diag_log text format ["NXTERRAIN|{""ev"":""h"",""world"":""%1"",""size"":%2,""cell"":%3,""n"":%4}", worldName, _size, _cell, _n];

for "_j" from 0 to (_n - 1) do {
    private _row = [];
    for "_i" from 0 to (_n - 1) do {
        _row pushBack (round (getTerrainHeightASL [_i * _cell, _j * _cell]));
    };
    // diag_log corta linhas com mais de 1044 caracteres: escreve a linha do mapa em pedaços de 100 alturas
    for "_c" from 0 to (_n - 1) step 100 do {
        diag_log text format ["NXTERRAIN|{""ev"":""r"",""j"":%1,""i"":%2,""h"":%3}", _j, _c, _row select [_c, 100]];
    };
    if ((_j mod 10) == 0) then { hintSilent format ["NEXT RADIO: copiando relevo %1 / %2", _j, _n]; sleep 0.01; };
};

diag_log text "NXTERRAIN|{""ev"":""end""}";
hintSilent "NEXT RADIO: relevo copiado. Agora rode tools/rpt-to-terrain.js";
