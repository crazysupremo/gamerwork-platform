// NEXT RADIO — mod do Arma 3. Liga sozinho ao abrir o jogo (postInit), sem mexer em missão.
// Só LÊ a posição do jogador local e escreve uma linha no log (.rpt) para o app NEXT RADIO.
class CfgPatches
{
    class NextRadio
    {
        name = "NEXT RADIO";
        author = "NEXT GAME";
        url = "";
        units[] = {};
        weapons[] = {};
        requiredVersion = 1.0;
        requiredAddons[] = {"A3_Functions_F"};
    };
};

class CfgFunctions
{
    class NXR
    {
        class Main
        {
            file = "nextradio\functions";
            class init { postInit = 1; };
            class dumpTerrain {};
        };
    };
};
