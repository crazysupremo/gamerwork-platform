/*
  NEXT RADIO — envia a posição do jogador local para o app (via log .rpt).
  Roda só em quem tem interface (jogador), nunca no servidor dedicado.
  Formato (1 linha, ~2x por segundo):
    NXRADIO|{"ev":"s","in":1,"x":1234,"y":5678,"z":10,"alive":true,"sr":true,"mr":false,"lr":false,"w":"Altis","r":[2000,8000,35000],"s":4821,"sd":0,"g":311}
*/
if (!hasInterface) exitWith {};

[] spawn {
    diag_log text "NXRADIO|{""ev"":""ready"",""v"":1}";
    private _wasIn = false;

    while { true } do {
        private _inMission = !isNull player && { time > 0 };

        if (_inMission) then {
            private _veh = vehicle player;
            private _p = getPosASL _veh;

            // Quais rádios o jogador TEM e com que alcance (regras padrão; a missão pode sobrescrever):
            //   curto  = rádio pessoal no inventário (item "ItemRadio")
            //   médio  = mochila de rádio OU dentro de qualquer veículo
            //   longo  = mochila de rádio OU dentro de qualquer veículo (a antena do veículo alcança mais)
            // Alcances (m): missionNamespace setVariable ["NXR_ranges", [curto, medio, longoMochila, longoVeiculo]];
            // Sobrescrever o que tem:  player setVariable ["NXR_radios", [curto, medio, longo]];  (true/false)
            // O servidor limita os valores (curto 3 km, médio 12 km, longo 50 km) e aplica o relevo do mapa.
            private _inVeh = (_veh != player);
            private _pack = ((toLower (backpack player)) find "radio") >= 0;
            private _rg = missionNamespace getVariable ["NXR_ranges", [2000, 8000, 20000, 35000]];
            private _sr = "ItemRadio" in (assignedItems player);
            private _mr = _inVeh || _pack;
            private _lr = _inVeh || _pack;
            private _rlr = if (_inVeh) then { _rg select 3 } else { _rg select 2 };
            private _ov = player getVariable ["NXR_radios", []];
            if (_ov isEqualType [] && { count _ov == 3 }) then { _sr = _ov select 0; _mr = _ov select 1; _lr = _ov select 2; };

            // Qual servidor do Arma: quem está em outra partida não ouve (só um número; -1 = editor/um jogador)
            private _sid = -1;
            if (isMultiplayer) then { _sid = 7; { _sid = (_sid * 31 + _x) mod 100003; } forEach (toArray serverName); };

            // Lado e esquadrão: o programa escolhe a frequência sozinho (netId é igual em todos os PCs; o nome muda com o idioma)
            private _grp = group player;
            private _side = [west, east, independent, civilian] find (side _grp);
            private _gid = 7;
            { _gid = (_gid * 31 + _x) mod 100003; } forEach (toArray (netId _grp));

            diag_log text format [
                "NXRADIO|{""ev"":""s"",""in"":1,""x"":%1,""y"":%2,""z"":%3,""alive"":%4,""sr"":%5,""mr"":%6,""lr"":%7,""w"":""%8"",""r"":[%9,%10,%11],""s"":%12,""sd"":%13,""g"":%14}",
                round (_p select 0), round (_p select 1), round (_p select 2), alive player, _sr, _mr, _lr,
                worldName, _rg select 0, _rg select 1, _rlr, _sid, _side, _gid
            ];
            _wasIn = true;
        } else {
            if (_wasIn) then {
                diag_log text "NXRADIO|{""ev"":""s"",""in"":0}";
                _wasIn = false;
            };
        };
        sleep 0.5;
    };
};
