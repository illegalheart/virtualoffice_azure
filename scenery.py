"""Original low-bandwidth pixel backgrounds aligned to percentage hit areas."""
def draw(theme):
    out=['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 400" preserveAspectRatio="none" shape-rendering="crispEdges">']
    def r(x,y,w,h,c):
        out.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" fill="#{c}"/>')
    def box(x,y,w,h,c,base='493041'):
        r(x,y,w,h,base)
        r(x+2,y+2,w-4,h-4,c)
        r(x+2,y+2,w-4,2,'ffffff69')
    def plant(x,y):
        r(x-10,y+6,22,4,'48213642')
        box(x-7,y-6,14,14,'edbc86')
        for dx,dy in [(-9,-11),(6,-13),(-4,-20),(0,-11),(-6,-8)]:
            r(x+dx-2,y+dy-2,11,10,'245544')
            r(x+dx,y+dy,7,6,'64a634')
            r(x+dx,y+dy,4,2,'c4ef53')
    def table(x,y,w):
        for a in [x+3,x+w-7]:
            r(a,y+12,5,13,'673942')
        box(x-10,y-3,15,21,'5164a2')
        box(x+w-6,y-3,15,21,'5164a2')
        box(x,y,w,20,'ae5838')
        box(x,y,w,16,'f8b957')
        r(x+w//2-5,y+5,10,6,'fff5e0')
        r(x+8,y+5,4,5,'995446')
    roof=theme=='shared-rooftop'
    lab=theme=='shared-server'
    large=theme=='2'
    horizon=68 if large else 120
    r(0,0,800,400,'34496e' if lab else '73ceff')
    for i in range(15):
        x=(i*149)%787
        y=i*13%30
        r(x,y+4,36,5,'fffaf2')
        r(x+9,y,14,5,'fffaf2')
    for i in range(42):
        h=13+i*37%(horizon-19)
        x=i*20
        box(x,horizon-h,22,h,['4772ba','365790','599eca'][i%3],'284072')
        for y in range(horizon-h+6,horizon-3,7):
            for a in [4,10,16]:
                r(x+a,y,3,3,'ffdd89' if lab else 'c5edff')
    if not roof:
        for x in range(0,801,80):
            r(x-3,0,6,horizon,'212c51')
            r(x-2,0,2,horizon,'b6bcdf')
            r(x+4,3,73,2,'c2f6ff')
    box(0,horizon-7,800,12,'93674c' if not roof else 'b2c8d1')
    for y in range(horizon+4,400,8):
        r(0,y,800,8,'374567' if lab else 'd28b5d')
        r(0,y,800,7,'697d9c' if lab else ['ffc780','ffbf76','fabb78'][y//8%3])
        r(0,y,800,1,'ffffff47')
        for x in range(y*17%83,800,83):
            r(x,y,1,7,'49294235')
            r(x+3,y+5,22,1,'ffffff27')
    if large:
        for j in range(10):
            x,y=48+j%5*144,80+j//5*66
            box(x,y,136,60,'cbf0f58a','325078')
            box(x+4,y+5,128,50,'ffe2ae','92bac4')
            table(x+41,y+21,56)
            plant(x+111,y+26)
            r(x+1,y+48,134,8,'74b5cc77')
        for j in range(4):
            x,y=416+j%2*176,218+j//2*88
            box(x,y,160,82,'ffe5b4','b06848')
            box(x+6,y+6,148,70,'ef955d','f7c781')
            box(x+25,y+13,103,35,'fb892b')
            for i in range(3):
                box(x+29+i*32,y+28,34,17,'ffba39')
            box(x+42,y+52,72,19,'b55e36')
            box(x+42,y+50,72,16,'e4994b')
            plant(x+141,y+34)
        for x in (18,764):
            for y in range(100,205,48):
                plant(x,y)
    elif lab:
        for x in range(20,780,64):
            box(x,35,56,102,'202949')
            for y in range(42,128,12):
                box(x+5,y,46,10,'3c5068')
                r(x+9,y+4,4,3,'40eabb')
                r(x+16,y+4,4,3,'ffbe41')
                r(x+26,y+4,20,2,'12162e')
    elif roof:
        for x in range(15,790,25):
            plant(x,136)
        for x in (27,735):
            for y in range(165,390,55):
                box(x,y,35,47,'539655')
                plant(x+16,y+19)
    else:
        box(20,87,760,56,'ae6838')
        box(15,85,770,14,'ffe4a3')
        for x in range(36,780,84):
            box(x,56,40,30,'4e5165')
            box(x+5,62,30,13,'afdef8')
            plant(x+55,87)
        for x in range(105,701,116):
            for y in (192,272,352):
                table(x-32,y,64)
    return ''.join(out)+'</svg>'
